import UIKit
import UniformTypeIdentifiers
import MobileCoreServices
import ImageIO

/// Lifecycle of the share sheet's `GET /api/ingest/stacks` fetch. Explicit so
/// the picker can tell "still loading" and "couldn't load" apart from a
/// genuinely empty account — an empty list of rows must only mean the server
/// said there are no lists.
private enum StacksLoadState {
    case loading
    case loaded
    case failed
}

/// Native share-sheet entry point for On The Beach.
///
/// When the user taps "On The Beach" in the share sheet, iOS/macOS instantiates
/// this controller inside the Share Extension process and hands us the shared
/// content via `extensionContext`. We show a small compose form so the user can
/// add an optional note, pick any number of lists (existing or new), and set an
/// optional scheduled reminder date, then POST the link to the app's ingest
/// endpoint (`/api/ingest/link`) with a `Bearer` token.
///
/// The extension talks to the server directly rather than opening the app, so a
/// share succeeds even when the app isn't running.
///
/// Unlike Apple's `SLComposeServiceViewController` (which swooshes away the
/// instant you tap Post, leaving nowhere to report a failure), this is a custom
/// form: the post is synchronous. We stay on screen with an "Adding…" spinner
/// — "Reading the page…" beside it while the server reads a shared link —
/// until the request finishes, flash a brief "Added" confirmation toast before
/// dismissing on success, and present a blocking error alert on failure.
/// Networking, the toast, and alerts live here in the container — which
/// outlives the child form/picker — so there's always a live view controller to
/// present them on.
final class ShareViewController: UIViewController {
    private struct Stack: Decodable {
        let id: Int
        let name: String
    }

    private struct StacksResponse: Decodable {
        let stacks: [Stack]
    }

    /// `GET /api/ingest/link-preview`: what the server can already tell about
    /// the shared link. `remindAt` is the day to pre-arm the "Release date"
    /// control with — a Bandcamp page for a record that isn't out yet says
    /// "releases 14 March 2026" in its credits, and that date is the whole
    /// point of the control. It comes back null for a record already out, so
    /// there's nothing to decide here: arm it when it's there.
    private struct LinkPreviewResponse: Decodable {
        let releaseDate: String?
        let remindAt: String?
    }

    /// The slice of the `POST /api/ingest/link` response the confirmation toast
    /// needs: whether anything was created or skipped as a duplicate, and which
    /// lists the item was filed into.
    private struct LinkResponse: Decodable {
        struct List: Decodable {
            let name: String
        }

        let itemsCreated: Int?
        let itemsSkipped: Int?
        let lists: [List]?

        enum CodingKeys: String, CodingKey {
            case itemsCreated = "items_created"
            case itemsSkipped = "items_skipped"
            case lists
        }
    }

    /// The `409 ambiguous_link` response from `POST /api/ingest/link`: the
    /// shared page names several releases and the server wants the user to
    /// pick which ones to add. Same payload shape the web app's link picker
    /// consumes from `POST /api/music-items`.
    struct AmbiguousLinkResponse: Decodable {
        struct Candidate: Decodable {
            let candidateId: String
            let artist: String?
            let title: String
            /// The entry's own cover art — never the listing page's banner.
            let artworkUrl: String?
            /// The entry's rank in the list, where the page numbered it.
            let rank: Int?
            /// Already in the library: the picker marks the row "In your
            /// list" and starts it unchecked, but it stays selectable — the
            /// server skips it and reports the count.
            let inLibrary: Bool?
        }

        let kind: String
        let message: String?
        let candidates: [Candidate]
    }

    /// Outcome of a post attempt: a confirmation or error message to show the
    /// user, or — for a link only — a page with several releases on it that
    /// needs the user to pick which to add before posting again.
    private enum PostResult {
        case success(String)
        case failure(String)
        case needsReleaseSelection(message: String, candidates: [AmbiguousLinkResponse.Candidate])
    }

    /// What the user is sharing: a link (posted to `/api/ingest/link`) or one
    /// or more images (each posted to `/api/ingest/photo`). The compose form,
    /// note, list picker, and reminder are identical either way — only the
    /// endpoint and payload differ, and every photo in a multi-select share is
    /// filed with the same note, lists, and reminder.
    ///
    /// A link carries the page title the share captured alongside it, when one
    /// exists — the one piece of metadata a marketplace page (eBay, Wallapop)
    /// won't give the server, whose fetches those sites block. It is posted as
    /// `pageTitle`: evidence for the server to parse, never a fetch target.
    private enum SharedContent {
        case link(URL, pageTitle: String?)
        case images([Data])
    }

    /// What extraction found: something postable, image attachments we
    /// couldn't decode or compress, or nothing usable at all. The failure cases
    /// are kept apart so the form can say which one happened instead of just
    /// showing an empty preview with Add greyed out.
    private enum SharedInput {
        case content(SharedContent)
        case unreadableImage
        case nothing
    }

    /// The result of posting one photo to `/api/ingest/photo`: the lists the
    /// created item was filed into, or why it failed. A multi-photo share is a
    /// queue of these, so the outcome is reported per photo and only turned
    /// into a single toast / alert once the queue drains or stops.
    private enum PhotoPostOutcome {
        case added(lists: [String])
        case failed(String)
    }

    /// Shown when a shared image can't be decoded or compressed into something
    /// postable — the one failure that happens before any request is made.
    private static let unreadablePhotoMessage =
        "Couldn't read that photo — try sharing it from Photos instead."

    private var sharedContent: SharedContent?
    private var stacksState: StacksLoadState = .loading
    private var stackNames: [String] = []
    private var stacksFetchInFlight = false
    private var selectedListNames: [String] = []

    /// Formats a chosen schedule as a locale-independent `yyyy-MM-dd` string —
    /// the same shape the web date picker sends to `/api/music-items/:id/reminder`.
    private static let scheduleFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()

    private let compose = ComposeFormController()
    private lazy var navController = UINavigationController(rootViewController: compose)
    /// The list picker while it's on screen, so posting state and the Add gate
    /// can be kept in step with the compose form's.
    private weak var listPicker: ListPickerViewController?
    /// The release picker while it's on screen (after a multi-release page came
    /// back ambiguous), so posting state locks it like the other screens.
    private weak var releasePicker: ReleasePickerViewController?

    // Read from the extension's Info.plist. `OTBBaseURL` is committed; the API
    // key is injected from a gitignored xcconfig at build time (see
    // native/ShareExtension/Secrets.example.xcconfig).
    private var baseURL: String {
        infoValue("OTBBaseURL") ?? "https://onthebeach.ricojam.es"
    }

    private var apiKey: String {
        infoValue("OTBIngestAPIKey") ?? ""
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        view.backgroundColor = OTBTheme.desktop
        OTBTheme.styleTitleBar(navController.navigationBar)

        addChild(navController)
        navController.view.frame = view.bounds
        navController.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(navController.view)
        navController.didMove(toParent: self)

        compose.onCancel = { [weak self] in self?.cancel() }
        compose.onPickList = { [weak self] in self?.pushListPicker() }
        compose.onSubmit = { [weak self] in self?.submit() }

        extractSharedContent { [weak self] input in
            guard let self else { return }
            switch input {
            case .content(let content):
                self.sharedContent = content
                switch content {
                case .link(let url, _):
                    self.compose.setURL(url)
                    self.fetchLinkPreview(for: url)
                case .images(let payloads):
                    // Keep bytes and previews in step: anything that won't
                    // decode here is dropped from both, so the filmstrip shows
                    // exactly what will be posted.
                    var readable: [Data] = []
                    var previews: [UIImage] = []
                    for data in payloads {
                        guard let image = UIImage(data: data) else { continue }
                        readable.append(data)
                        previews.append(image)
                    }
                    if previews.isEmpty {
                        self.sharedContent = nil
                        self.compose.setUnavailable(Self.unreadablePhotoMessage)
                    } else {
                        self.sharedContent = .images(readable)
                        self.compose.setImages(previews)
                    }
                }
            case .unreadableImage:
                self.sharedContent = nil
                self.compose.setUnavailable(Self.unreadablePhotoMessage)
            case .nothing:
                self.sharedContent = nil
                self.compose.setUnavailable("Nothing to add from this share.")
            }
            // Extraction is async, so the picker may already be on screen when
            // the content lands — ungate its Add button too.
            self.listPicker?.canAdd = self.compose.canSubmit
        }
        fetchStacks()
    }

    // MARK: - List picker

    private func pushListPicker() {
        let picker = ListPickerViewController(
            state: stacksState,
            stacks: stackNames,
            selected: selectedListNames
        )
        // The picker is multi-select and pushed (no Done button), so it reports
        // the full selection on every toggle — the user commits by tapping back.
        picker.onSelectionChanged = { [weak self] names in
            guard let self else { return }
            self.selectedListNames = names
            // A newly-created list should show up as an option next time too.
            for name in names where !self.stackNames.contains(name) {
                self.stackNames.append(name)
            }
            self.compose.setListNames(names)
        }
        picker.onRetry = { [weak self] in self?.fetchStacks() }
        // Picking a list is usually the last thing the user does, so the picker
        // carries its own Add button: post from here rather than making them
        // walk back to the compose form just to tap the same button.
        picker.canAdd = compose.canSubmit
        picker.onAdd = { [weak self] in self?.submit() }
        listPicker = picker
        navController.pushViewController(picker, animated: true)
    }

    // MARK: - Submit / cancel

    /// Posts the shared content with whatever the compose form currently holds.
    /// Called from the form's Add button, the list picker's, and — with the
    /// chosen candidate ids — the release picker's, so all send exactly the
    /// same note, lists, reminder, and rating.
    ///
    /// `selectedCandidateIds` is empty on a first post. When the shared page
    /// names several releases the server answers 409 with the candidates
    /// instead of adding anything; we show the release picker and come back
    /// through here with the user's selection.
    ///
    /// A first post of a link shows "Reading the page…" beside the spinner:
    /// the server reads the whole page before it can answer, and a long
    /// best-of list runs to most of its fetch budget. The sheet can't tell a
    /// roundup from an ordinary album share until that answer arrives, so the
    /// caption says "page" — "Reading the list…" would be wrong for the
    /// album. The re-post from the release picker adds no caption, and a
    /// photo share keeps its own "2 of 5".
    private func submit(selectedCandidateIds: [String] = []) {
        guard let sharedContent else {
            // Add is disabled without content, so this shouldn't be reachable —
            // but silently dismissing the sheet would look like a successful add.
            presentError("There's nothing here to add.")
            return
        }
        let note = compose.noteText
        let remindAt = compose.remindAt
        let rating = compose.rating

        let handle: (PostResult) -> Void = { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let message):
                self.presentSuccess(message)
            case .failure(let message):
                self.setPosting(false)
                self.presentError(message)
            case .needsReleaseSelection(let message, let candidates):
                self.setPosting(false)
                self.pushReleasePicker(message: message, candidates: candidates)
            }
        }

        var progress: String?
        if case .link = sharedContent, selectedCandidateIds.isEmpty {
            progress = "Reading the page…"
        }
        setPosting(true, progress: progress)

        switch sharedContent {
        case .link(let url, let pageTitle):
            postLink(
                url: url,
                pageTitle: pageTitle,
                note: note,
                listNames: selectedListNames,
                remindAt: remindAt,
                rating: rating,
                selectedCandidateIds: selectedCandidateIds,
                completion: handle
            )
        case .images(let payloads):
            postPhotos(
                payloads,
                note: note,
                listNames: selectedListNames,
                remindAt: remindAt,
                rating: rating,
                completion: handle
            )
        }
    }

    /// Applies the "Adding…" state to every screen in the stack, so whichever
    /// one the user submitted from shows the spinner and is locked against
    /// re-entry (including navigating between them mid-request).
    ///
    /// `progress` is the caption beside the spinner: "Reading the page…"
    /// while the server reads a shared link's page, or the "2 of 5" of a
    /// multi-photo share — both take long enough that a bare spinner looks
    /// stuck.
    private func setPosting(_ posting: Bool, progress: String? = nil) {
        compose.setPosting(posting, progress: progress)
        listPicker?.setPosting(posting, progress: progress)
        releasePicker?.setPosting(posting, progress: progress)
    }

    /// Pushes the release picker after the server reported the shared page
    /// mentions several releases. Add posts the link again with the chosen
    /// candidate ids; back returns to whatever screen the user submitted from
    /// with everything they'd already filled in intact.
    private func pushReleasePicker(
        message: String,
        candidates: [AmbiguousLinkResponse.Candidate]
    ) {
        let picker = ReleasePickerViewController(message: message, candidates: candidates)
        picker.onAdd = { [weak self] ids in self?.submit(selectedCandidateIds: ids) }
        releasePicker = picker
        navController.pushViewController(picker, animated: true)
    }

    /// Flashes a checkmark toast over the form, then closes the sheet. Completing
    /// the request immediately gave no visible feedback, so the user couldn't tell
    /// a successful add from the sheet just vanishing.
    private func presentSuccess(_ message: String) {
        view.endEditing(true)

        let checkmark = UIImageView(image: UIImage(systemName: "checkmark.circle.fill"))
        checkmark.tintColor = OTBTheme.ledGreen
        checkmark.contentMode = .scaleAspectFit

        let label = UILabel()
        label.text = message
        label.font = OTBTheme.ui(14, bold: true)
        label.textColor = .black
        label.textAlignment = .center
        label.numberOfLines = 0

        let stack = UIStackView(arrangedSubviews: [checkmark, label])
        stack.axis = .vertical
        stack.spacing = 8
        stack.alignment = .center
        stack.translatesAutoresizingMaskIntoConstraints = false

        // A raised chrome "window" with a hard offset shadow (no blur, zero
        // radius) — the app's --shadow-window signature.
        let toast = BeveledView(style: .raised, fill: OTBTheme.chrome)
        toast.layer.shadowColor = UIColor.black.cgColor
        toast.layer.shadowOpacity = 1
        toast.layer.shadowRadius = 0
        toast.layer.shadowOffset = CGSize(width: 4, height: 4)
        toast.translatesAutoresizingMaskIntoConstraints = false

        toast.addSubview(stack)
        view.addSubview(toast)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: toast.topAnchor, constant: 20),
            stack.bottomAnchor.constraint(equalTo: toast.bottomAnchor, constant: -20),
            stack.leadingAnchor.constraint(equalTo: toast.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: toast.trailingAnchor, constant: -24),
            checkmark.widthAnchor.constraint(equalToConstant: 44),
            checkmark.heightAnchor.constraint(equalToConstant: 44),
            toast.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            toast.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            toast.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 32),
            toast.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -32),
        ])

        toast.alpha = 0
        toast.transform = CGAffineTransform(scaleX: 0.9, y: 0.9)
        UIView.animate(withDuration: 0.2) {
            toast.alpha = 1
            toast.transform = .identity
        }
        UINotificationFeedbackGenerator().notificationOccurred(.success)

        DispatchQueue.main.asyncAfter(deadline: .now() + 1.1) { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
        }
    }

    private func presentError(_ message: String) {
        let alert = UIAlertController(title: "Couldn't add", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        navController.present(alert, animated: true)
    }

    private func cancel() {
        let error = NSError(domain: "es.ricojam.onthebeach.ShareExtension", code: 0)
        extensionContext?.cancelRequest(withError: error)
    }

    // MARK: - Extracting the shared content

    /// Walks the extension's input items to work out what's being shared: a
    /// link or one or more images.
    ///
    /// A **link** is preferred when present — the common case is a music URL,
    /// and a shared web page often carries a thumbnail image we don't want. So
    /// we look for a URL first (a real `public.url` attachment, most apps),
    /// then a `public.plain-text` blob that embeds a URL (Safari often shares
    /// "Page Title\nhttps://…"), and only if neither yields a link do we fall
    /// back to the **image** attachments (shared photos, e.g. record covers).
    /// Selecting several photos in Photos hands us one attachment each, so we
    /// take *all* of them rather than just the first — the multi-select share
    /// the Info.plist activation rule now allows. Any that won't decode are
    /// dropped and the rest still posted; only if none survive do we report the
    /// share as unreadable. The very last resort is a URL recovered from the
    /// item's attributed text — some apps (e.g. Apple Music) carry the link
    /// there rather than as an attachment.
    ///
    /// For links, `url(from:)` / `link(from:)` do the decoding, because the
    /// loaded item is not always a `URL`: on macOS a `public.url` item arrives
    /// as `Data` holding the URL string (see below), and text branches arrive
    /// as `String`. Getting that coercion wrong is what left the Add button
    /// permanently disabled when sharing from Apple Music on macOS.
    ///
    /// The page title is kept alongside the link wherever the share carries
    /// one — the text before the URL in a "Page Title\nhttps://…" blob, or the
    /// item's `attributedContentText` when the link arrived as an attachment.
    /// Marketplace pages (eBay, Wallapop) block server fetches, so this
    /// captured title is the only evidence the server gets; it is posted as
    /// `pageTitle` and never as a fetch target.
    private func extractSharedContent(completion: @escaping (SharedInput) -> Void) {
        let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        let providers = items.flatMap { $0.attachments ?? [] }

        let urlType = UTType.url.identifier
        let textType = UTType.plainText.identifier
        let imageType = UTType.image.identifier

        let imageProviders = providers.filter { $0.hasItemConformingToTypeIdentifier(imageType) }

        // No link found: use the shared images if there are any, otherwise
        // recover a link from the item's attributed text as a final fallback.
        let fallback: () -> Void = {
            guard !imageProviders.isEmpty else {
                completion(Self.linkFromText(items) ?? .nothing)
                return
            }
            self.loadImages(from: imageProviders) { payloads in
                if payloads.isEmpty {
                    // The share carried only images we couldn't decode or
                    // compress. A link recovered from the text is still worth
                    // posting; otherwise say so rather than leaving the form
                    // blank.
                    completion(Self.linkFromText(items) ?? .unreadableImage)
                } else {
                    completion(.content(.images(payloads)))
                }
            }
        }

        if let provider = providers.first(where: { $0.hasItemConformingToTypeIdentifier(urlType) }) {
            provider.loadItem(forTypeIdentifier: urlType, options: nil) { item, _ in
                DispatchQueue.main.async {
                    if let url = Self.url(from: item) {
                        // The link arrived as an attachment, but the page title
                        // often rides along in the item's attributed text.
                        let title = Self.pageTitle(from: items, url: url)
                        completion(.content(.link(url, pageTitle: title)))
                    } else {
                        fallback()
                    }
                }
            }
            return
        }

        if let provider = providers.first(where: { $0.hasItemConformingToTypeIdentifier(textType) }) {
            provider.loadItem(forTypeIdentifier: textType, options: nil) { item, _ in
                DispatchQueue.main.async {
                    if let link = Self.link(from: item) {
                        // A bare URL in the text provider can still ride with
                        // the page title in the attributed text — consult it
                        // just as the attachment branch does.
                        let title = link.title ?? Self.pageTitle(from: items, url: link.url)
                        completion(.content(.link(link.url, pageTitle: title)))
                    } else {
                        fallback()
                    }
                }
            }
            return
        }

        fallback()
    }

    /// Recovers a link from the input items' attributed text, or `nil`.
    private nonisolated static func linkFromText(_ items: [NSExtensionItem]) -> SharedInput? {
        let text = items.compactMap { $0.attributedContentText?.string }.joined(separator: "\n")
        return linkAndTitle(in: text).map { .content(.link($0.url, pageTitle: $0.title)) }
    }

    /// The first link in the text and the words before it — the "Page Title"
    /// of a "Page Title\nhttps://…" share. The words are nil when the text is
    /// only the link: the URL is never posted as its own title.
    private nonisolated static func linkAndTitle(in text: String) -> (url: URL, title: String?)? {
        guard let detector = try? NSDataDetector(
            types: NSTextCheckingResult.CheckingType.link.rawValue
        ) else { return nil }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let match = detector.firstMatch(in: text, options: [], range: range),
              let url = match.url,
              let matchRange = Range(match.range, in: text)
        else { return nil }
        let before = text[..<matchRange.lowerBound]
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (url, before.isEmpty ? nil : before)
    }

    /// The title the extension items' attributed text carries for this link.
    /// A `public.url` attachment often arrives with the page title in
    /// `attributedContentText` — "Title\nURL", or the title alone. Words that
    /// accompany some *other* link say nothing about this one, and the URL
    /// itself is never a title.
    private nonisolated static func pageTitle(from items: [NSExtensionItem], url: URL) -> String? {
        let text = items.compactMap { $0.attributedContentText?.string }
            .joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }

        if let range = text.range(of: url.absoluteString) {
            let before = text[..<range.lowerBound]
                .trimmingCharacters(in: .whitespacesAndNewlines)
            // Words sitting behind another link describe that link, not this one.
            if linkAndTitle(in: String(before)) != nil { return nil }
            return before.isEmpty ? nil : before
        }
        // The attachment URL may be normalised or percent-encoded differently
        // from the text, so an exact search can miss it. Split with the
        // detector instead, keeping its title only when the detected link is
        // on the same host — words beside some other link say nothing here.
        // Strip a leading "www." on both sides: the normaliser adds it to the
        // attachment URL while the text may carry the bare country host.
        if let found = linkAndTitle(in: text) {
            let bareHost: (String?) -> String? = { host in
                guard let lowered = host?.lowercased() else { return nil }
                return lowered.hasPrefix("www.") ? String(lowered.dropFirst(4)) : lowered
            }
            guard let host = bareHost(found.url.host),
                  host == bareHost(url.host) else { return nil }
            return found.title
        }
        return text
    }

    /// Loads every image attachment and hands back their downscaled JPEG bytes
    /// on the main queue, in the order they were shared. Attachments that can't
    /// be decoded or compressed are dropped, so the result can be shorter than
    /// the input (and empty when none of them survived).
    ///
    /// The providers load in parallel — a multi-select share of full-resolution
    /// photos spends most of its time decoding and re-encoding, and doing that
    /// serially would leave the sheet blank for noticeably longer. Each result
    /// is written to its own slot behind a serial queue, since the callbacks
    /// arrive on whatever queue `loadItem` chooses.
    private func loadImages(from providers: [NSItemProvider], completion: @escaping ([Data]) -> Void) {
        var loaded = [Data?](repeating: nil, count: providers.count)
        let slots = DispatchQueue(label: "es.ricojam.onthebeach.ShareExtension.images")
        let group = DispatchGroup()

        for (index, provider) in providers.enumerated() {
            group.enter()
            provider.loadItem(forTypeIdentifier: UTType.image.identifier, options: nil) { item, _ in
                let data = Self.imageData(from: item)
                slots.async {
                    loaded[index] = data
                    group.leave()
                }
            }
        }

        group.notify(queue: .main) { completion(loaded.compactMap { $0 }) }
    }

    /// Coerces whatever `loadItem` hands back for an image into downscaled JPEG
    /// bytes. Depending on the source app the item is a file `URL`, raw `Data`,
    /// or a `UIImage`. We normalise to a `UIImage`, then re-encode via
    /// `downscaledJPEG(_:)` so the upload stays under the server's size cap
    /// (see `MAX_IMAGE_BASE64_LENGTH` in server/uploads.ts); a full-resolution
    /// phone photo would otherwise be rejected as too large.
    private nonisolated static func imageData(from item: NSSecureCoding?) -> Data? {
        let image: UIImage?
        if let uiImage = item as? UIImage {
            image = uiImage
        } else if let url = item as? URL, let data = try? Data(contentsOf: url) {
            image = UIImage(data: data)
        } else if let data = item as? Data {
            image = UIImage(data: data)
        } else {
            image = nil
        }
        return image.flatMap(downscaledJPEG)
    }

    /// The downscale/quality ladder to walk while the encoded photo is still
    /// too big. Mirrors `imageCompressionAttempts` in src/ui/domain/scan.ts.
    private nonisolated static func compressionAttempts(
        maxEdge: CGFloat,
        quality: CGFloat
    ) -> [(maxEdge: CGFloat, quality: CGFloat)] {
        [
            (maxEdge, quality),
            (maxEdge, quality * 0.75),
            ((maxEdge * 0.75).rounded(), quality * 0.7),
            ((maxEdge * 0.5).rounded(), quality * 0.6),
            ((maxEdge * 0.35).rounded(), quality * 0.5),
        ]
    }

    /// Downscales an image so its longest edge is at most 1024px and encodes it
    /// as JPEG — mirroring the web app's `encodeImageFile` (src/lib/encode-image.ts)
    /// so both share paths produce uploads the server will accept.
    ///
    /// A 1024px sleeve at quality 0.85 usually lands well under the limit, but a
    /// detailed cover can still encode past it, so we compress harder down the
    /// ladder until the base64 payload fits rather than posting a doomed request.
    /// If nothing fits we post the smallest attempt anyway — a rejection then is
    /// no worse than not trying.
    private nonisolated static func downscaledJPEG(_ image: UIImage) -> Data? {
        // Ceiling for the base64 payload we post, in characters — the same budget
        // the web app uses (`MAX_UPLOAD_BASE64_LENGTH` in src/ui/domain/scan.ts).
        // The binding limit is SvelteKit's request body limit, which 413s an
        // oversized upload before the ingest route ever runs.
        let maxUploadBase64Length = 460_000
        var smallest: Data?

        for attempt in compressionAttempts(maxEdge: 1024, quality: 0.85) {
            guard let data = encodedJPEG(image, maxEdge: attempt.maxEdge, quality: attempt.quality)
            else { continue }

            if base64Length(ofByteCount: data.count) <= maxUploadBase64Length {
                return data
            }
            if let current = smallest, data.count >= current.count {
                continue
            }
            smallest = data
        }

        return smallest
    }

    /// Base64 encodes 3 bytes into 4 characters, padded up to the next multiple
    /// of 4 — so we can size the payload without building the string.
    private nonisolated static func base64Length(ofByteCount count: Int) -> Int {
        ((count + 2) / 3) * 4
    }

    private nonisolated static func encodedJPEG(
        _ image: UIImage,
        maxEdge: CGFloat,
        quality: CGFloat
    ) -> Data? {
        let longest = max(image.size.width, image.size.height)
        let scale = longest > maxEdge ? maxEdge / longest : 1
        let target = CGSize(width: image.size.width * scale, height: image.size.height * scale)

        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        let renderer = UIGraphicsImageRenderer(size: target, format: format)
        let resized = renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: target))
        }
        return resized.jpegData(compressionQuality: quality)
    }

    /// Coerces whatever `NSItemProvider.loadItem` hands back into a URL.
    ///
    /// iOS delivers a `public.url` item as a `URL`, but macOS / Mac Catalyst
    /// delivers the same item as `Data` containing the URL's UTF-8 string — so
    /// `item as? URL` alone silently returns nil there. Text items arrive as a
    /// `String`. We try URL, then String, then Data, and only trust a parsed
    /// string if it has a scheme (so a bare title isn't turned into a
    /// schemeless URL); otherwise we scan the text for an embedded link.
    private nonisolated static func url(from item: NSSecureCoding?) -> URL? {
        if let url = item as? URL { return url }

        let text: String?
        if let string = item as? String {
            text = string
        } else if let data = item as? Data {
            text = String(data: data, encoding: .utf8)
        } else {
            text = nil
        }
        guard let text else { return nil }

        // Only a whitespace-free string is a bare URL — see `link(from:)`:
        // iOS 17's `URL(string:)` encodes invalid characters rather than
        // failing, so a "URL\ntitle" blob must go to the detector instead.
        // Trim first: a bare URL with a trailing newline (common for public.url
        // Data) is still a bare URL, not text for the detector to truncate.
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.contains(where: { $0.isWhitespace }),
           let url = URL(string: trimmed), url.scheme != nil {
            return url
        }
        return firstURL(in: text)
    }

    /// Like `url(from:)`, but keeps the title a text share carries alongside
    /// the link ("Page Title\nhttps://…"). A bare `URL` item — or text that is
    /// only a URL — has no title; the URL is never posted as its own.
    private nonisolated static func link(from item: NSSecureCoding?) -> (url: URL, title: String?)? {
        if let url = item as? URL { return (url, nil) }

        let text: String?
        if let string = item as? String {
            text = string
        } else if let data = item as? Data {
            text = String(data: data, encoding: .utf8)
        } else {
            text = nil
        }
        guard let text else { return nil }

        // Only a whitespace-free string is a bare URL: on iOS 17+ `URL(string:)`
        // percent-encodes invalid characters rather than failing, so a
        // "URL\ntitle" blob would otherwise be swallowed whole as one mangled
        // link. Anything with whitespace goes to the splitter instead. Trim
        // first so a bare URL with a trailing newline still takes this path.
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.contains(where: { $0.isWhitespace }),
           let url = URL(string: trimmed), url.scheme != nil {
            return (url, nil)
        }
        return linkAndTitle(in: text)
    }

    private nonisolated static func firstURL(in text: String) -> URL? {
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else {
            return nil
        }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        let match = detector.firstMatch(in: text, options: [], range: range)
        return match?.url
    }

    // MARK: - Loading lists for the picker

    private func fetchStacks() {
        guard !stacksFetchInFlight else { return }
        setStacksState(.loading)

        guard !apiKey.isEmpty,
              let endpoint = URL(string: baseURL + "/api/ingest/stacks") else {
            setStacksState(.failed)
            return
        }
        var request = URLRequest(url: endpoint)
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 15
        stacksFetchInFlight = true

        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            DispatchQueue.main.async {
                guard let self else { return }
                self.stacksFetchInFlight = false

                if let http = response as? HTTPURLResponse,
                   !(200..<300).contains(http.statusCode) {
                    self.setStacksState(.failed)
                    return
                }
                guard let data,
                      let payload = try? JSONDecoder().decode(StacksResponse.self, from: data) else {
                    self.setStacksState(.failed)
                    return
                }

                // Keep any lists the user created from the picker while the
                // request was in flight — the server list predates them.
                let serverNames = payload.stacks.map(\.name)
                let localOnly = self.stackNames.filter { name in
                    !serverNames.contains { $0.caseInsensitiveCompare(name) == .orderedSame }
                }
                self.stackNames = serverNames + localOnly
                // Point the stored selection at the canonical rows even when
                // the picker isn't on screen, so it can't later carry both
                // spellings of a locally created list.
                let reconciledSelection = self.selectedListNames.map { chosen in
                    self.stackNames.first { $0.caseInsensitiveCompare(chosen) == .orderedSame } ?? chosen
                }
                if reconciledSelection != self.selectedListNames {
                    self.selectedListNames = reconciledSelection
                    self.compose.setListNames(reconciledSelection)
                }
                self.setStacksState(.loaded)
            }
        }.resume()
    }

    /// Move the list fetch to `state` and bring the picker along if it is
    /// already on screen. The picker never renders from an empty array alone:
    /// it receives the fetch lifecycle too, so loading/failure can't look like
    /// an empty account.
    private func setStacksState(_ state: StacksLoadState) {
        stacksState = state
        listPicker?.applyStacks(state: state, names: stackNames)
    }

    // MARK: - Reading what the shared page already says

    /// Asks the server what it can fill in for this link and, when it answers
    /// with a release still to come, pre-arms the "Release date" control with
    /// that day — so sharing a pre-order schedules it for release day without
    /// the user having to read the date off the page and re-enter it.
    ///
    /// Best-effort by design: a failure, a slow answer, or a page with no date
    /// simply leaves the form as it was. The extraction that feeds this is
    /// async too, so the answer can land after the user has started filling the
    /// form in — `prefillReleaseDate` leaves their own choice alone.
    private func fetchLinkPreview(for url: URL) {
        guard !apiKey.isEmpty,
              var components = URLComponents(string: baseURL + "/api/ingest/link-preview") else {
            return
        }
        components.queryItems = [URLQueryItem(name: "url", value: url.absoluteString)]
        guard let endpoint = components.url else { return }

        var request = URLRequest(url: endpoint)
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 15

        URLSession.shared.dataTask(with: request) { [weak self] data, _, _ in
            guard let self, let data,
                  let payload = try? JSONDecoder().decode(LinkPreviewResponse.self, from: data),
                  let remindAt = payload.remindAt else {
                return
            }
            DispatchQueue.main.async { self.applyLinkPreview(remindAt: remindAt) }
        }.resume()
    }

    /// Turns the preview's `yyyy-MM-dd` into the picker's date, on the main
    /// queue — the same formatter the schedule is posted back with, so what the
    /// sheet shows and what the server stores are the same day.
    private func applyLinkPreview(remindAt: String) {
        guard let date = Self.scheduleFormatter.date(from: remindAt) else { return }
        compose.prefillReleaseDate(date)
    }

    // MARK: - Posting to the ingest endpoint

    private func postLink(
        url: URL,
        pageTitle: String?,
        note: String,
        listNames: [String],
        remindAt: Date?,
        rating: Int?,
        selectedCandidateIds: [String] = [],
        completion: @escaping (PostResult) -> Void
    ) {
        guard let endpoint = URL(string: baseURL + "/api/ingest/link") else {
            completion(.failure("Misconfigured server URL."))
            return
        }
        guard !apiKey.isEmpty else {
            completion(.failure("Missing ingest API key in build config."))
            return
        }

        var payload: [String: Any] = ["url": url.absoluteString]
        // The listing title the share captured while the page was loaded —
        // evidence for a marketplace link, whose page the server can't fetch.
        // Only a title line that exists is sent; never the URL itself.
        if let pageTitle, !pageTitle.isEmpty { payload["pageTitle"] = pageTitle }
        if !note.isEmpty { payload["notes"] = note }
        if !listNames.isEmpty { payload["listNames"] = listNames }
        // Send the schedule as a plain yyyy-MM-dd date, matching the web reminder
        // control; the server parses it with `new Date(...)`.
        if let remindAt { payload["remindAt"] = Self.scheduleFormatter.string(from: remindAt) }
        // A star picked on the form, as the whole-star number the server stores.
        if let rating { payload["rating"] = rating }
        // The user's answer to an earlier ambiguous (multi-release) response.
        if !selectedCandidateIds.isEmpty { payload["selectedCandidateIds"] = selectedCandidateIds }

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else {
            completion(.failure("Couldn't prepare that link to send."))
            return
        }
        request.httpBody = body
        // 30s rather than the server's own 20s page-fetch budget: reading a
        // large roundup can use all of that before the answer even starts,
        // and a client timeout at or below the budget would cut off a scrape
        // that was about to succeed.
        request.timeoutInterval = 30

        URLSession.shared.dataTask(with: request) { data, response, error in
            let result: PostResult
            if let error {
                result = .failure("Couldn't reach On The Beach: \(error.localizedDescription)")
            } else {
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if (200...299).contains(status) {
                    result = .success(Self.successMessage(from: data))
                } else if status == 409, let ambiguous = Self.ambiguousResponse(from: data) {
                    result = .needsReleaseSelection(
                        message: ambiguous.message ?? "This link mentions several releases. Pick one or more to add.",
                        candidates: ambiguous.candidates
                    )
                } else {
                    result = .failure(Self.failureMessage(status: status, data: data, isPhoto: false))
                }
            }
            DispatchQueue.main.async { completion(result) }
        }.resume()
    }

    /// Decodes a 409 body as the multi-release payload, or nil when the
    /// conflict is something else (so it falls through to the error alert).
    private nonisolated static func ambiguousResponse(from data: Data?) -> AmbiguousLinkResponse? {
        guard let data,
              let payload = try? JSONDecoder().decode(AmbiguousLinkResponse.self, from: data),
              payload.kind == "ambiguous_link",
              !payload.candidates.isEmpty
        else { return nil }
        return payload
    }

    /// Posts the shared photos to `/api/ingest/photo`, one request per photo,
    /// in the order they were shared.
    ///
    /// The endpoint takes a single image — it saves the artwork, vision-scans it,
    /// and creates one item — so a multi-select share is a short queue of posts
    /// rather than one big upload. That also keeps every request inside the
    /// server's size budget and lets a failure say how far it got. They go one
    /// at a time rather than in parallel: each post runs a vision scan server
    /// side, and the "2 of 5" caption only means anything for an ordered queue.
    ///
    /// On failure we stop and keep the photos that haven't been posted as the
    /// pending share, so tapping Add again retries just those instead of
    /// duplicating the ones already saved.
    private func postPhotos(
        _ payloads: [Data],
        note: String,
        listNames: [String],
        remindAt: Date?,
        rating: Int?,
        completion: @escaping (PostResult) -> Void
    ) {
        let total = payloads.count
        var pending = payloads
        // The lists the server reports filing into. They're the same for every
        // photo (same request payload), so the last answer stands for all.
        var filedInto: [String] = []

        func postNext() {
            guard let next = pending.first else {
                completion(.success(Self.photoSuccessMessage(count: total, lists: filedInto)))
                return
            }
            // A caption is only worth showing when there's a queue to get through.
            self.setPosting(true, progress: total > 1 ? "\(total - pending.count + 1) of \(total)" : nil)

            self.postPhoto(
                imageData: next,
                note: note,
                listNames: listNames,
                remindAt: remindAt,
                rating: rating
            ) { outcome in
                switch outcome {
                case .added(let lists):
                    pending.removeFirst()
                    if !lists.isEmpty { filedInto = lists }
                    postNext()
                case .failed(let message):
                    let added = total - pending.count
                    // Leave only what's outstanding on the form, so a retry
                    // can't double-add the photos already saved.
                    self.setPendingPhotos(pending)
                    completion(.failure(Self.photoFailureMessage(added: added, total: total, message: message)))
                }
            }
        }

        postNext()
    }

    /// Replaces the queued photos after a multi-photo share failed part-way
    /// through, so both the preview and the next Add cover only what's left.
    private func setPendingPhotos(_ payloads: [Data]) {
        guard !payloads.isEmpty else { return }
        sharedContent = .images(payloads)
        compose.setImages(payloads.compactMap { UIImage(data: $0) })
    }

    /// Posts one shared image to `/api/ingest/photo`. The image is sent as base64
    /// JSON — the same shape the web add-form's scan flow uses — alongside the
    /// same note, lists, reminder, and rating the link path sends, so the server
    /// files, schedules, and rates the created item identically. The lists it
    /// reports back are handed to the caller, which builds the confirmation
    /// toast once the whole queue has been posted.
    private func postPhoto(
        imageData: Data,
        note: String,
        listNames: [String],
        remindAt: Date?,
        rating: Int?,
        completion: @escaping (PhotoPostOutcome) -> Void
    ) {
        guard let endpoint = URL(string: baseURL + "/api/ingest/photo") else {
            completion(.failed("Misconfigured server URL."))
            return
        }
        guard !apiKey.isEmpty else {
            completion(.failed("Missing ingest API key in build config."))
            return
        }

        var payload: [String: Any] = ["imageBase64": imageData.base64EncodedString()]
        if !note.isEmpty { payload["notes"] = note }
        if !listNames.isEmpty { payload["listNames"] = listNames }
        if let remindAt { payload["remindAt"] = Self.scheduleFormatter.string(from: remindAt) }
        if let rating { payload["rating"] = rating }

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else {
            completion(.failed("Couldn't prepare that photo to send."))
            return
        }
        request.httpBody = body
        request.timeoutInterval = 30

        URLSession.shared.dataTask(with: request) { data, response, error in
            let outcome: PhotoPostOutcome
            if let error {
                outcome = .failed("Couldn't reach On The Beach: \(error.localizedDescription)")
            } else {
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if (200...299).contains(status) {
                    outcome = .added(lists: Self.listNames(from: data))
                } else {
                    outcome = .failed(Self.failureMessage(status: status, data: data, isPhoto: true))
                }
            }
            DispatchQueue.main.async { completion(outcome) }
        }.resume()
    }

    /// The lists an ingest response reports the item was filed into.
    private nonisolated static func listNames(from data: Data?) -> [String] {
        guard let data, let payload = try? JSONDecoder().decode(LinkResponse.self, from: data) else {
            return []
        }
        return (payload.lists ?? []).map(\.name)
    }

    /// Turns a non-2xx response into something the person sharing can act on.
    ///
    /// The old message pasted the raw response body into the alert, which for a
    /// 413 is the adapter's HTML error page rather than anything readable — so
    /// an upload that was too big looked like a generic failure. Known statuses
    /// get plain English; anything else falls back to the server's JSON `error`
    /// field (never a raw HTML body) alongside the status code.
    private nonisolated static func failureMessage(status: Int, data: Data?, isPhoto: Bool) -> String {
        switch status {
        case 401:
            return "Unauthorized — check the ingest API key."
        case 413:
            return isPhoto
                ? "That photo was too big to send, even after compressing it. Try sharing a smaller image."
                : "That share was too big to send."
        case 503:
            return "On The Beach isn't accepting shares right now. Try again later."
        case 500...599:
            return "On The Beach couldn't save that (\(status)). Try again in a moment."
        default:
            if let detail = serverError(from: data) {
                return "\(detail) (\(status))"
            }
            return "Add failed (\(status))."
        }
    }

    /// Pulls the `error` field out of the API's JSON error body, if that's what
    /// came back. Returns nil for an empty or non-JSON body (e.g. an HTML error
    /// page), so those never reach the alert verbatim.
    private nonisolated static func serverError(from data: Data?) -> String? {
        guard let data,
              let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let message = payload["error"] as? String
        else { return nil }

        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return trimmed.count > 200 ? String(trimmed.prefix(200)) + "…" : trimmed
    }

    /// Builds the confirmation toast text from the ingest response: "Added",
    /// "Added 3 releases" when a multi-release selection created several items,
    /// "Added to Jazz, Chill", or "Already saved" when the link was a duplicate
    /// (still worth confirming — a re-share still files it into lists and sets
    /// the reminder).
    ///
    /// A multi-release pick can do both at once, and then the toast says so:
    /// "Added 27 releases, 3 already in your list". The picked rows the library
    /// already held are skipped server-side, and a bare "Added 27 releases"
    /// would leave the user wondering what became of the other three. When
    /// nothing was created but several were skipped, the count is the answer:
    /// "All 3 already in your list". A single skip keeps "Already saved".
    /// An unparseable body is still a 2xx, so fall back to "Added".
    private nonisolated static func successMessage(from data: Data?) -> String {
        guard let data, let payload = try? JSONDecoder().decode(LinkResponse.self, from: data) else {
            return "Added"
        }
        let created = payload.itemsCreated ?? 0
        let skipped = payload.itemsSkipped ?? 0
        let base: String
        if created > 0, skipped > 0 {
            let added = created == 1 ? "Added 1 release" : "Added \(created) releases"
            base = "\(added), \(skipped) already in your list"
        } else if created > 1 {
            base = "Added \(created) releases"
        } else if skipped > 1 {
            base = "All \(skipped) already in your list"
        } else if skipped > 0 {
            base = "Already saved"
        } else {
            base = "Added"
        }
        let names = (payload.lists ?? []).map(\.name)
        return names.isEmpty ? base : "\(base) to \(names.joined(separator: ", "))"
    }

    /// The confirmation toast for a photo share: "Added", "Added 3 photos", plus
    /// the lists they were filed into. Photos are posted one request each, so
    /// the count is how many of them succeeded rather than anything the last
    /// response says.
    private nonisolated static func photoSuccessMessage(count: Int, lists: [String]) -> String {
        let base = count > 1 ? "Added \(count) photos" : "Added"
        return lists.isEmpty ? base : "\(base) to \(lists.joined(separator: ", "))"
    }

    /// The alert for a photo share that failed. When it's one photo that's just
    /// the reason; when a queue stopped part-way it leads with how many made it,
    /// because those are saved and only the rest are still on the form.
    private nonisolated static func photoFailureMessage(added: Int, total: Int, message: String) -> String {
        guard added > 0 else { return message }
        return "Added \(added) of \(total) photos. \(message) Tap Add to retry the rest."
    }

    private func infoValue(_ key: String) -> String? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String,
              !value.isEmpty else { return nil }
        return value
    }
}

/// The "Adding…" bar item shared by all three screens: a spinner, plus an
/// optional caption beside it — "Reading the page…" while the server reads a
/// shared link's page, or "2 of 5" for a multi-photo share. Both take long
/// enough that a bare spinner reads as stuck. Spinner and caption are white
/// because the navigation bar is the blue title-bar gradient — a default grey
/// spinner all but disappears on it.
private final class PostingIndicator: UIView {
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let caption = UILabel()
    private let stack = UIStackView()

    init() {
        super.init(frame: .zero)

        spinner.color = .white
        caption.font = OTBTheme.ui(12, bold: true)
        caption.textColor = .white
        caption.isHidden = true

        stack.addArrangedSubview(spinner)
        stack.addArrangedSubview(caption)
        stack.axis = .horizontal
        stack.spacing = 6
        stack.alignment = .center
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: topAnchor),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    /// A bar button item sizes its custom view from this, so report the stack's
    /// fitting size — left to a zero frame the indicator can lay out to nothing
    /// and vanish from the bar.
    override var intrinsicContentSize: CGSize {
        stack.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
    }

    /// Spins, showing `progress` alongside when there's a queue to report.
    func start(_ progress: String?) {
        spinner.startAnimating()
        caption.text = progress
        caption.isHidden = progress?.isEmpty ?? true
        // The caption appearing — or growing from "9 of 10" — changes our width.
        invalidateIntrinsicContentSize()
    }

    func stop() {
        spinner.stopAnimating()
    }
}

/// The web app's star control, mirrored natively: five ★ glyphs, tap one to
/// rate 1–5 whole stars, tap the lit star again to clear. Lit stars use the
/// app's --star-gold, unlit ones the --chrome-darker outline colour — exactly
/// the palette `.rating-stars` paints in main.css. Whole stars only: the sheet
/// is a capture form, and finer steps are the app's own control.
///
/// `value` is `nil` until a star is picked (and after a clear), and the form
/// only sends `rating` when non-nil — the same absent-means-untouched contract
/// the reminder follows, so an unrated share can't clobber a stored rating.
private final class StarRatingControl: UIControl {
    /// The picked whole-star value, 1…5; nil before a pick or after a clear.
    private(set) var value: Int?

    private let stars: [UILabel] = (1...5).map { star in
        let label = UILabel()
        label.text = "★"
        label.font = OTBTheme.ui(22)
        label.textAlignment = .center
        label.isUserInteractionEnabled = false
        label.tag = star
        return label
    }

    /// The star the current touch began in — see `touchesEnded`: a rating
    /// commits only when down and up land on the same star, like the web
    /// control's five separate buttons.
    private var touchStar: Int?

    override init(frame: CGRect) {
        super.init(frame: frame)

        let row = UIStackView(arrangedSubviews: stars)
        row.axis = .horizontal
        row.spacing = 2
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate(
            stars.map { $0.widthAnchor.constraint(equalToConstant: 32) } + [
                row.topAnchor.constraint(equalTo: topAnchor),
                row.bottomAnchor.constraint(equalTo: bottomAnchor),
                row.leadingAnchor.constraint(equalTo: leadingAnchor),
                row.trailingAnchor.constraint(equalTo: trailingAnchor),
            ]
        )

        isAccessibilityElement = true
        accessibilityLabel = "Rating"
        // Adjustable, so VoiceOver can set and clear the rating by swiping —
        // the web control it mirrors is five real buttons.
        accessibilityTraits = .adjustable
        accessibilityHint = "Swipe up or down to adjust. Going below one clears the rating."
        paint()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    /// VoiceOver's swipe up: step up one star, from "Not rated" to one and
    /// capped at five.
    override func accessibilityIncrement() {
        let next = (value ?? 0) + 1
        guard next <= 5 else { return }
        value = next
        paint()
    }

    /// VoiceOver's swipe down: step down one star, and going below one clears
    /// the rating — the tap-again-to-clear rule.
    override func accessibilityDecrement() {
        guard let current = value else { return }
        value = current > 1 ? current - 1 : nil
        paint()
    }

    /// Remembers the star a touch begins in — see `touchesEnded`.
    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let point = touches.first?.location(in: self) else { return }
        touchStar = stars.first { $0.frame.contains(point) }?.tag
    }

    /// A tap picks the star it lands in; tapping the one already lit clears
    /// the rating — the web control's tap-again-to-clear rule. Only when the
    /// touch began on that star, though: like the web control's five separate
    /// buttons, a touch that begins on one star and ends on another rates
    /// nothing.
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        defer { touchStar = nil }
        guard let point = touches.first?.location(in: self),
              let began = touchStar,
              let star = stars.first(where: { $0.frame.contains(point) }),
              star.tag == began else { return }
        value = value == star.tag ? nil : star.tag
        paint()
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        touchStar = nil
    }

    private func paint() {
        for star in stars {
            let lit = value.map { star.tag <= $0 } ?? false
            star.textColor = lit ? OTBTheme.starGold : OTBTheme.chromeDarker
        }
        accessibilityValue = value.map { "\($0) of 5" } ?? "Not rated"
    }
}

/// The compose form: an optional note field, a tappable "List" row, a "Rating"
/// row of tappable stars, and a "Release date" switch that reveals a date
/// picker, with Cancel/Add in the navigation bar. It owns no state and does no
/// networking — it reports Cancel, Add (with the note text and any chosen
/// date), and List taps back to its container via closures.
private final class ComposeFormController: UIViewController, UITextViewDelegate {
    var onCancel: (() -> Void)?
    var onSubmit: (() -> Void)?
    var onPickList: (() -> Void)?

    /// The note as typed, trimmed. Read by the container on submit — from this
    /// screen's Add button or the list picker's — so the form stays the single
    /// source of truth for what gets posted.
    var noteText: String {
        noteView.text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The chosen date, or `nil` when "Release date" is off. Still posted as the
    /// item's `remindAt` — the server schedules the reminder for that day.
    var remindAt: Date? {
        scheduleSwitch.isOn ? datePicker.date : nil
    }

    /// The picked whole-star rating (1–5), or `nil` while none is picked.
    /// Posted as the item's `rating` — the same half-step scale the web app's
    /// star control writes, whole steps because a tap is a whole star.
    var rating: Int? {
        ratingControl.value
    }

    /// Whether there's anything to post yet — mirrored onto the list picker's
    /// Add button so both are gated on the same condition.
    var canSubmit: Bool { hasContent && !isPosting }

    private let statusLabel = UILabel()
    /// The shared photos, side by side in a horizontally scrolling filmstrip —
    /// one image fills the well as before, several become thumbnails you can
    /// swipe through to check what's about to be added.
    private let imageStrip = UIStackView()
    private let imageScroll = UIScrollView()
    private let imageWell = BeveledView(style: .field, fill: OTBTheme.chromeWhite)
    private let noteView = UITextView()
    private let notePlaceholder = UILabel()
    private let listValueLabel = UILabel()
    private let ratingControl = StarRatingControl()
    private let scheduleSwitch = UISwitch()
    private let datePicker = UIDatePicker()
    /// Whether the user has set the "Release date" switch themselves — see
    /// `prefillReleaseDate`.
    private var scheduleTouched = false
    private let postingIndicator = PostingIndicator()
    private lazy var postingItem = UIBarButtonItem(customView: postingIndicator)
    private lazy var addButton = OTBTheme.addBarButton(target: self, action: #selector(didTapAdd))

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "On The Beach"
        view.backgroundColor = OTBTheme.chrome

        navigationItem.leftBarButtonItem = UIBarButtonItem(
            barButtonSystemItem: .cancel, target: self, action: #selector(didTapCancel)
        )
        navigationItem.rightBarButtonItem = addButton
        // Nothing to post until a URL is extracted.
        addButton.isEnabled = false

        // The status line (errors, photo counts) reads like a terminal line:
        // mono type, navy on chrome.
        statusLabel.font = OTBTheme.mono(11)
        statusLabel.textColor = OTBTheme.navy
        statusLabel.numberOfLines = 2
        statusLabel.lineBreakMode = .byTruncatingMiddle

        // Shared images get a sunken white well preview, seated inside the 2px
        // bevel like the note field. Hidden until an image is actually shared.
        // The well holds a scrolling filmstrip so a multi-photo share shows
        // every photo rather than only the first.
        imageStrip.axis = .horizontal
        imageStrip.spacing = 4
        imageStrip.translatesAutoresizingMaskIntoConstraints = false
        imageScroll.showsHorizontalScrollIndicator = false
        imageScroll.translatesAutoresizingMaskIntoConstraints = false
        imageScroll.addSubview(imageStrip)
        imageWell.translatesAutoresizingMaskIntoConstraints = false
        imageWell.addSubview(imageScroll)
        imageWell.isHidden = true

        // A sunken white well for the note, matching the app's --bevel-field inputs.
        noteView.font = OTBTheme.ui(14)
        noteView.textColor = .black
        noteView.backgroundColor = .clear
        noteView.textContainerInset = UIEdgeInsets(top: 8, left: 6, bottom: 8, right: 6)
        noteView.delegate = self

        notePlaceholder.text = "Add a note (optional)"
        notePlaceholder.font = OTBTheme.ui(14)
        notePlaceholder.textColor = OTBTheme.chromeDark

        // Schedule: a compact date picker revealed only when "Release date" is on, so
        // an unscheduled share sends no date. Default to tomorrow, and never let
        // the user pick a past day.
        datePicker.datePickerMode = .date
        datePicker.preferredDatePickerStyle = .compact
        datePicker.tintColor = OTBTheme.winBlue
        datePicker.minimumDate = Calendar.current.startOfDay(for: Date())
        datePicker.date = Calendar.current.date(byAdding: .day, value: 1, to: Date()) ?? Date()
        datePicker.isHidden = true

        // Seat the note text view inside a sunken field well, inset by the 2px bevel.
        let noteField = BeveledView(style: .field, fill: OTBTheme.chromeWhite)
        noteField.translatesAutoresizingMaskIntoConstraints = false
        noteView.translatesAutoresizingMaskIntoConstraints = false
        noteField.addSubview(noteView)
        noteView.addSubview(notePlaceholder)
        notePlaceholder.translatesAutoresizingMaskIntoConstraints = false

        let listRow = makeListRow()
        let ratingRow = makeRatingRow()
        let scheduleRow = makeScheduleRow()

        let stack = UIStackView(
            arrangedSubviews: [statusLabel, imageWell, noteField, listRow, ratingRow, scheduleRow, datePicker]
        )
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)

        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: guide.topAnchor, constant: 16),
            stack.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 16),
            stack.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -16),
            imageWell.heightAnchor.constraint(equalToConstant: 140),
            imageScroll.topAnchor.constraint(equalTo: imageWell.topAnchor, constant: 2),
            imageScroll.bottomAnchor.constraint(equalTo: imageWell.bottomAnchor, constant: -2),
            imageScroll.leadingAnchor.constraint(equalTo: imageWell.leadingAnchor, constant: 2),
            imageScroll.trailingAnchor.constraint(equalTo: imageWell.trailingAnchor, constant: -2),
            // The strip defines the scrollable content; its height is pinned to
            // the visible well so the thumbnails fill it and only scroll sideways.
            imageStrip.topAnchor.constraint(equalTo: imageScroll.contentLayoutGuide.topAnchor),
            imageStrip.bottomAnchor.constraint(equalTo: imageScroll.contentLayoutGuide.bottomAnchor),
            imageStrip.leadingAnchor.constraint(equalTo: imageScroll.contentLayoutGuide.leadingAnchor),
            imageStrip.trailingAnchor.constraint(equalTo: imageScroll.contentLayoutGuide.trailingAnchor),
            imageStrip.heightAnchor.constraint(equalTo: imageScroll.frameLayoutGuide.heightAnchor),
            noteField.heightAnchor.constraint(equalToConstant: 96),
            noteView.topAnchor.constraint(equalTo: noteField.topAnchor, constant: 2),
            noteView.bottomAnchor.constraint(equalTo: noteField.bottomAnchor, constant: -2),
            noteView.leadingAnchor.constraint(equalTo: noteField.leadingAnchor, constant: 2),
            noteView.trailingAnchor.constraint(equalTo: noteField.trailingAnchor, constant: -2),
            notePlaceholder.topAnchor.constraint(equalTo: noteView.topAnchor, constant: 8),
            notePlaceholder.leadingAnchor.constraint(equalTo: noteView.leadingAnchor, constant: 10),
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        noteView.becomeFirstResponder()
    }

    /// Builds the "Lists — None ›" row as a tappable stack (no iOS 15 button APIs).
    private func makeListRow() -> UIView {
        let container = PressableBeveledView(style: .raised, fill: OTBTheme.chromePanel)
        container.onTap = { [weak self] in self?.onPickList?() }

        let title = UILabel()
        title.text = "Lists"
        title.font = OTBTheme.ui(14)
        title.textColor = .black

        listValueLabel.text = "None"
        listValueLabel.font = OTBTheme.ui(14)
        listValueLabel.textColor = OTBTheme.chromeDarker
        listValueLabel.textAlignment = .right
        listValueLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let chevron = UIImageView(image: UIImage(systemName: "chevron.right"))
        chevron.tintColor = OTBTheme.chromeDark
        chevron.setContentHuggingPriority(.required, for: .horizontal)

        let row = UIStackView(arrangedSubviews: [title, listValueLabel, chevron])
        row.axis = .horizontal
        row.spacing = 8
        row.alignment = .center
        row.isLayoutMarginsRelativeArrangement = true
        row.layoutMargins = UIEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)
        row.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(row)
        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: container.topAnchor),
            row.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            row.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: container.trailingAnchor),
        ])
        return container
    }

    /// Builds the "Rating" row: a title and the star control, right-aligned so
    /// the compose rows read label → value like the List and Release date rows.
    private func makeRatingRow() -> UIView {
        let container = BeveledView(style: .raised, fill: OTBTheme.chromePanel)

        let title = UILabel()
        title.text = "Rating"
        title.font = OTBTheme.ui(14)
        title.textColor = .black
        title.setContentHuggingPriority(.defaultLow, for: .horizontal)

        ratingControl.setContentHuggingPriority(.required, for: .horizontal)

        let row = UIStackView(arrangedSubviews: [title, ratingControl])
        row.axis = .horizontal
        row.spacing = 8
        row.alignment = .center
        row.isLayoutMarginsRelativeArrangement = true
        row.layoutMargins = UIEdgeInsets(top: 8, left: 12, bottom: 8, right: 12)
        row.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(row)
        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: container.topAnchor),
            row.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            row.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: container.trailingAnchor),
        ])
        return container
    }

    /// Builds the "Release date" row: a title and a switch that reveals the date picker.
    private func makeScheduleRow() -> UIView {
        let container = BeveledView(style: .raised, fill: OTBTheme.chromePanel)

        let title = UILabel()
        title.text = "Release date"
        title.font = OTBTheme.ui(14)
        title.textColor = .black
        title.setContentHuggingPriority(.defaultLow, for: .horizontal)

        scheduleSwitch.onTintColor = OTBTheme.winBlue
        scheduleSwitch.addTarget(self, action: #selector(didToggleSchedule), for: .valueChanged)
        scheduleSwitch.setContentHuggingPriority(.required, for: .horizontal)

        let row = UIStackView(arrangedSubviews: [title, scheduleSwitch])
        row.axis = .horizontal
        row.spacing = 8
        row.alignment = .center
        row.isLayoutMarginsRelativeArrangement = true
        row.layoutMargins = UIEdgeInsets(top: 8, left: 12, bottom: 8, right: 12)
        row.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(row)
        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: container.topAnchor),
            row.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            row.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: container.trailingAnchor),
        ])
        return container
    }

    // MARK: - Updates from the container

    /// Records the shared link and unlocks Add. The URL itself isn't shown —
    /// the status line is kept for errors and photo counts.
    func setURL(_ url: URL?) {
        statusLabel.isHidden = true
        imageWell.isHidden = true
        setHasContent(url != nil)
    }

    /// Explains, on the status line, why there's nothing to post — an image we
    /// couldn't read, or a share with nothing usable in it. Add stays disabled
    /// either way; without this the sheet just showed an empty form and left
    /// the user guessing.
    func setUnavailable(_ message: String) {
        statusLabel.text = message
        statusLabel.isHidden = false
        statusLabel.numberOfLines = 0
        statusLabel.lineBreakMode = .byWordWrapping
        imageWell.isHidden = true
        setHasContent(false)
    }

    /// Shows the shared photos in the preview well and enables Add. Called
    /// instead of `setURL` when the share payload is photos rather than a link.
    ///
    /// One photo fills the well exactly as it always did. Several become
    /// thumbnails in a swipeable filmstrip, with a count on the status line —
    /// so a multi-select share says how many are about to be added even before
    /// you scroll through them.
    func setImages(_ images: [UIImage]) {
        for view in imageStrip.arrangedSubviews {
            view.removeFromSuperview()
        }
        for image in images {
            let thumbnail = UIImageView(image: image)
            thumbnail.contentMode = .scaleAspectFit
            thumbnail.clipsToBounds = true
            imageStrip.addArrangedSubview(thumbnail)
            // A lone photo spans the well; a filmstrip gets fixed-width frames
            // so mixed portrait/landscape sleeves line up.
            let width = images.count > 1
                ? thumbnail.widthAnchor.constraint(equalToConstant: 120)
                : thumbnail.widthAnchor.constraint(equalTo: imageScroll.frameLayoutGuide.widthAnchor)
            width.isActive = true
        }
        imageScroll.setContentOffset(.zero, animated: false)
        imageWell.isHidden = images.isEmpty

        statusLabel.text = images.count > 1 ? "\(images.count) photos" : nil
        statusLabel.isHidden = images.count < 2
        statusLabel.numberOfLines = 1
        statusLabel.lineBreakMode = .byTruncatingTail

        setHasContent(!images.isEmpty)
    }

    /// Tracks whether there's anything to post (a URL or an image), so both the
    /// initial extraction and `setPosting` gate the Add button off the same flag.
    private var hasContent = false
    private func setHasContent(_ value: Bool) {
        hasContent = value
        addButton.isEnabled = value && !isPosting
    }

    /// Fills the "Release date" control in from the shared page's own date and
    /// switches it on, revealing the picker so the date is visible rather than
    /// applied behind a closed switch.
    ///
    /// The preview it comes from is async, so this can arrive after the user
    /// has already touched the switch themselves — their choice wins, whichever
    /// way they set it. A date before today can't be shown by the picker
    /// (`minimumDate` is the start of today), so it's ignored; the server only
    /// sends a date still to come.
    func prefillReleaseDate(_ date: Date) {
        guard !scheduleTouched, date >= (datePicker.minimumDate ?? date) else { return }

        datePicker.date = date
        scheduleSwitch.setOn(true, animated: true)
        UIView.animate(withDuration: 0.2) { self.datePicker.isHidden = false }
    }

    /// Reflects the chosen lists in the "List" row: "None", the single name, or
    /// all names joined so the user can see everything the item will be filed into.
    func setListNames(_ names: [String]) {
        listValueLabel.text = names.isEmpty ? "None" : names.joined(separator: ", ")
    }

    private var isPosting = false

    /// While posting, swap the Add button for a spinner (with the "2 of 5"
    /// caption when a queue of photos is going up) and block re-entry.
    func setPosting(_ posting: Bool, progress: String? = nil) {
        isPosting = posting
        view.isUserInteractionEnabled = !posting
        if posting {
            postingIndicator.start(progress)
            // The same bar item every time, so updating the caption mid-queue
            // doesn't swap the view out from under the user.
            navigationItem.rightBarButtonItem = postingItem
        } else {
            postingIndicator.stop()
            navigationItem.rightBarButtonItem = addButton
            addButton.isEnabled = hasContent
        }
    }

    // MARK: - Actions

    @objc private func didTapCancel() { onCancel?() }

    /// Reveal or hide the date picker alongside the "Release date" switch.
    @objc private func didToggleSchedule() {
        // Once the user has decided for themselves, a late-arriving preview of
        // the shared page must not undo it.
        scheduleTouched = true
        UIView.animate(withDuration: 0.2) {
            self.datePicker.isHidden = !self.scheduleSwitch.isOn
        }
    }

    @objc private func didTapAdd() { onSubmit?() }

    // MARK: - UITextViewDelegate

    func textViewDidChange(_ textView: UITextView) {
        notePlaceholder.isHidden = !textView.text.isEmpty
    }
}

private extension UITableViewController {
    /// Resize `tableHeaderView` to the height its own Auto Layout asks for.
    ///
    /// Table header views are laid out by frame, not by constraints, so a header
    /// built with Auto Layout (the release picker's message banner) keeps
    /// whatever height it was given until it's measured and re-set. Call from
    /// `viewDidLayoutSubviews`; the height check stops the re-assignment from
    /// looping.
    func sizeTableHeaderToFit() {
        guard let header = tableView.tableHeaderView else { return }
        let height = header.systemLayoutSizeFitting(
            CGSize(width: tableView.bounds.width, height: UIView.layoutFittingCompressedSize.height),
            withHorizontalFittingPriority: .required,
            verticalFittingPriority: .fittingSizeLevel
        ).height
        if abs(header.frame.height - height) > 0.5 {
            header.frame.size = CGSize(width: tableView.bounds.width, height: height)
            tableView.tableHeaderView = header
        }
    }
}

/// A multi-select list picker pushed onto the compose form's navigation stack.
///
/// Shows every existing list with a checkmark for the ones the item will go into,
/// plus a "New list…" row that prompts for a name. Tapping a list toggles it; an
/// item can belong to any number of lists (or none). The full selection is
/// reported via `onSelectionChanged` after every change — the server resolves the
/// names (creating any new), so no id round-trip is needed.
///
/// A **search field** is pinned above the rows — the native twin of the web app's
/// `StackDropdown` box, down to the "Search or add a list…" placeholder. Typing
/// filters the existing lists, and Return files the item into whatever was typed
/// (matching an existing list by name, or creating one) so a long collection
/// doesn't have to be scrolled through on a phone-sized sheet. It stays put while
/// the rows scroll, so it's still there once you're deep in the list.
///
/// There's also an **Add** button in the top right, mirroring the compose form's:
/// choosing a list is normally the last decision, so the user can post from here
/// and close the sheet without first navigating back.
private final class ListPickerViewController: UIViewController,
    UITableViewDataSource, UITableViewDelegate, UITextFieldDelegate {
    var onSelectionChanged: (([String]) -> Void)?
    var onAdd: (() -> Void)?
    /// Called when the user taps the failed-to-load row.
    var onRetry: (() -> Void)?

    /// Mirrors the compose form's Add gate — there's nothing to post until the
    /// shared link or image has been extracted.
    var canAdd = false {
        didSet { addButton.isEnabled = canAdd && !isPosting }
    }

    private var state: StacksLoadState
    private var names: [String]
    // Selection order is preserved so the compose row and payload stay stable.
    private var selected: [String]

    /// The rows. Owned rather than inherited from `UITableViewController`,
    /// whose view *is* its table — there'd be nowhere to hang a field that
    /// doesn't scroll with the rows.
    private let tableView = UITableView(frame: .zero, style: .plain)
    private let searchField = UITextField()
    /// The trimmed search text. Empty means "show every list".
    private var query = ""

    /// The lists section 0 actually shows. `localizedStandardContains` is the
    /// case- and diacritic-insensitive match the Finder uses, so "cafe" finds
    /// "Café jazz" and "JAZZ" finds "Jazz finds".
    private var visibleNames: [String] {
        query.isEmpty ? names : names.filter { $0.localizedStandardContains(query) }
    }

    /// The name the "New list" row would create: whatever is in the search field,
    /// unless it already names an existing list (nothing to create then — the
    /// row falls back to prompting for a name).
    private var newListNameFromQuery: String? {
        guard !query.isEmpty, !names.contains(where: { $0.caseInsensitiveCompare(query) == .orderedSame })
        else { return nil }
        return query
    }

    /// What section 0 shows when there are no existing rows to list: a single
    /// status row that says whether the lists are still loading, couldn't be
    /// fetched, or truly don't exist yet. Only when the field is empty — while
    /// typing, the "New list" row is all the user needs.
    private enum StatusRow {
        case loading
        case failed
        case empty
    }

    private var statusRow: StatusRow? {
        guard query.isEmpty else { return nil }
        // A failed fetch keeps its Retry row even after the user has created a
        // local list — otherwise the server's existing lists could never be
        // fetched for the rest of the share.
        if case .failed = state { return .failed }
        guard names.isEmpty else { return nil }
        switch state {
        case .loading: return .loading
        case .failed: return .failed
        case .loaded: return .empty
        }
    }

    private lazy var addButton = OTBTheme.addBarButton(target: self, action: #selector(didTapAdd))
    private let postingIndicator = PostingIndicator()
    private lazy var postingItem = UIBarButtonItem(customView: postingIndicator)
    private var isPosting = false

    init(state: StacksLoadState, stacks: [String], selected: [String]) {
        self.state = state
        self.names = stacks
        self.selected = selected
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    /// Adopt the container's latest fetch state and list names — called when
    /// the request that was in flight as the picker opened (or a retry) lands.
    func applyStacks(state: StacksLoadState, names: [String]) {
        self.state = state
        self.names = names
        // A list created locally while the fetch was in flight may differ only
        // in case from the server's spelling. Point the selection at the
        // canonical row so the checkmark reflects it and the payload can't
        // carry both spellings.
        let reconciled = selected.map { chosen in
            names.first { $0.caseInsensitiveCompare(chosen) == .orderedSame } ?? chosen
        }
        let selectionChanged = reconciled != selected
        self.selected = reconciled
        if selectionChanged { onSelectionChanged?(reconciled) }
        tableView.reloadData()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Lists"
        // The Winamp black playlist: black well, light-blue text, navy separators.
        view.backgroundColor = OTBTheme.playlistBg
        tableView.backgroundColor = OTBTheme.playlistBg
        tableView.separatorColor = OTBTheme.navyBorder
        tableView.tintColor = OTBTheme.accent // checkmark colour
        tableView.dataSource = self
        tableView.delegate = self
        // Flicking through the results puts the keyboard away.
        tableView.keyboardDismissMode = .onDrag

        // The search band is a sibling of the table pinned under the title bar,
        // not the table's own `tableHeaderView`: a header scrolls off with the
        // rows, so on the collection this screen exists for — dozens of lists —
        // the field is gone by the time you've scrolled far enough to want it.
        // Pinned, it's on screen whatever the rows are doing, and its height
        // comes from Auto Layout rather than from measuring a frame-laid-out
        // header.
        let searchBand = makeSearchHeader()
        searchBand.translatesAutoresizingMaskIntoConstraints = false
        tableView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(searchBand)
        view.addSubview(tableView)
        NSLayoutConstraint.activate([
            searchBand.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            searchBand.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            searchBand.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.topAnchor.constraint(equalTo: searchBand.bottomAnchor),
            tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(keyboardFrameChanged),
            name: UIResponder.keyboardWillChangeFrameNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(keyboardWillHide),
            name: UIResponder.keyboardWillHideNotification,
            object: nil
        )

        navigationItem.rightBarButtonItem = addButton
        addButton.isEnabled = canAdd
    }

    /// The search band: a sunken white field (the app's `--bevel-field` input)
    /// on a chrome band, so it reads as window furniture below the title bar
    /// rather than as another list row.
    private func makeSearchHeader() -> UIView {
        let container = UIView()
        container.backgroundColor = OTBTheme.chrome

        let well = BeveledView(style: .field, fill: OTBTheme.chromeWhite)
        well.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(well)

        searchField.font = OTBTheme.ui(14)
        searchField.textColor = .black
        searchField.tintColor = OTBTheme.winBlue
        searchField.backgroundColor = .clear
        searchField.borderStyle = .none
        searchField.attributedPlaceholder = NSAttributedString(
            string: "Search or add a list…",
            attributes: [.foregroundColor: OTBTheme.chromeDark, .font: OTBTheme.ui(14)]
        )
        searchField.autocapitalizationType = .sentences
        searchField.autocorrectionType = .no
        searchField.clearButtonMode = .whileEditing
        // Return files the item into the typed name, so there's nothing to
        // submit while the field is empty.
        searchField.enablesReturnKeyAutomatically = true
        searchField.addTarget(self, action: #selector(didChangeQuery), for: .editingChanged)
        searchField.addTarget(self, action: #selector(didSubmitQuery), for: .primaryActionTriggered)
        // Only for the clear button, which doesn't reliably report itself as an
        // edit — everything else comes through `.editingChanged`.
        searchField.delegate = self
        searchField.translatesAutoresizingMaskIntoConstraints = false
        well.addSubview(searchField)

        NSLayoutConstraint.activate([
            well.topAnchor.constraint(equalTo: container.topAnchor, constant: 8),
            well.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -8),
            well.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 12),
            well.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -12),
            searchField.topAnchor.constraint(equalTo: well.topAnchor, constant: 8),
            searchField.bottomAnchor.constraint(equalTo: well.bottomAnchor, constant: -8),
            searchField.leadingAnchor.constraint(equalTo: well.leadingAnchor, constant: 8),
            searchField.trailingAnchor.constraint(equalTo: well.trailingAnchor, constant: -8),
        ])
        return container
    }

    // MARK: - Keyboard

    /// Keep the rows clear of the keyboard. A table view only manages insets for
    /// cells it's editing, and this field lives in the header — without this the
    /// keyboard sits on top of the matches you just filtered down to, which on a
    /// share sheet is most of the screen.
    @objc private func keyboardFrameChanged(_ note: Notification) {
        guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else {
            return
        }
        // The keyboard rect arrives in window coordinates; in the table's own
        // space the overlap is what it hides of the visible rows. The safe-area
        // inset is already applied to the content, so don't count it twice.
        let overlap = tableView.convert(frame, from: nil).intersection(tableView.bounds).height
        setKeyboardInset(max(0, overlap - view.safeAreaInsets.bottom))
    }

    @objc private func keyboardWillHide() {
        setKeyboardInset(0)
    }

    private func setKeyboardInset(_ inset: CGFloat) {
        tableView.contentInset.bottom = inset
        tableView.verticalScrollIndicatorInsets.bottom = inset
    }

    /// While a post is in flight, swap Add for a spinner (with the "2 of 5"
    /// caption when a queue of photos is going up) and lock the screen —
    /// including the back button, so the request can't be re-entered from the
    /// compose form.
    func setPosting(_ posting: Bool, progress: String? = nil) {
        isPosting = posting
        tableView.isUserInteractionEnabled = !posting
        searchField.isEnabled = !posting
        navigationItem.hidesBackButton = posting
        if posting {
            // Get the keyboard out of the way of the spinner and the toast.
            searchField.resignFirstResponder()
            postingIndicator.start(progress)
            navigationItem.rightBarButtonItem = postingItem
        } else {
            postingIndicator.stop()
            navigationItem.rightBarButtonItem = addButton
            addButton.isEnabled = canAdd
        }
    }

    @objc private func didTapAdd() { onAdd?() }

    // MARK: - Search

    /// Re-filter as the user types. Only the rows change — the selection is kept
    /// whole, so filtering a list out never un-files the item from it.
    @objc private func didChangeQuery() {
        query = (searchField.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        tableView.reloadData()
    }

    /// Return files the item into whatever was typed: an existing list when the
    /// name matches one (any case), otherwise a new list by that name — the same
    /// shortcut the web dropdown's Enter key gives you.
    @objc private func didSubmitQuery() {
        addList(named: query)
    }

    private func clearSearch() {
        searchField.text = ""
        query = ""
        tableView.reloadData()
    }

    /// The ⓧ button: restore the full list along with the empty field.
    func textFieldShouldClear(_ textField: UITextField) -> Bool {
        clearSearch()
        return true
    }

    // Section 0: existing lists (checkmark = selected). Section 1: "New list…".
    func numberOfSections(in tableView: UITableView) -> Int { 2 }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        guard section == 0 else { return 1 }
        return visibleNames.count + (statusRow == nil ? 0 : 1)
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "cell")
            ?? UITableViewCell(style: .default, reuseIdentifier: "cell")

        cell.backgroundColor = .clear
        cell.textLabel?.font = OTBTheme.ui(14)
        // Keep the selected-row highlight in the Winamp blue rather than iOS grey.
        let highlight = UIView()
        highlight.backgroundColor = OTBTheme.playlistSelectedBg
        cell.selectedBackgroundView = highlight

        if indexPath.section == 1 {
            // With something typed, the row names what it will create, so a
            // search that matches nothing turns into "add it" without a detour
            // through the prompt.
            cell.textLabel?.text = newListNameFromQuery.map { "New list “\($0)”" } ?? "New list…"
            cell.textLabel?.textColor = OTBTheme.accent
            cell.accessoryType = .none
            return cell
        }

        if let status = statusRow, indexPath.row == 0 {
            switch status {
            case .loading:
                cell.textLabel?.text = "Loading lists…"
                cell.textLabel?.textColor = OTBTheme.playlistText
            case .failed:
                cell.textLabel?.text = "Couldn't load lists — tap to retry"
                cell.textLabel?.textColor = OTBTheme.accent
            case .empty:
                cell.textLabel?.text = "No lists yet"
                cell.textLabel?.textColor = OTBTheme.playlistText
            }
            cell.accessoryType = .none
            return cell
        }

        let name = visibleNames[indexPath.row - (statusRow == nil ? 0 : 1)]
        cell.textLabel?.text = name
        cell.textLabel?.textColor = OTBTheme.playlistText
        cell.accessoryType = selected.contains(name) ? .checkmark : .none
        return cell
    }

    /// Zebra-stripe the existing-list rows, matching the playlist's alternating
    /// row backgrounds (--playlist-bg / --playlist-bg-alt).
    func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
        guard indexPath.section == 0 else {
            cell.backgroundColor = OTBTheme.playlistBg
            return
        }
        cell.backgroundColor = indexPath.row.isMultiple(of: 2) ? OTBTheme.playlistBg : OTBTheme.playlistBgAlt
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)

        if indexPath.section == 0, let status = statusRow, indexPath.row == 0 {
            if case .failed = status { onRetry?() }
            return
        }

        if indexPath.section == 1 {
            if let typed = newListNameFromQuery {
                addList(named: typed)
            } else {
                promptForNewList()
            }
            return
        }

        let row = indexPath.row - (statusRow == nil ? 0 : 1)
        toggle(visibleNames[row])
        tableView.reloadRows(at: [indexPath], with: .none)
    }

    /// Add or remove a name from the selection, then report the new full set.
    private func toggle(_ name: String) {
        if let index = selected.firstIndex(of: name) {
            selected.remove(at: index)
        } else {
            selected.append(name)
        }
        onSelectionChanged?(selected)
    }

    /// Files the item into a list by name — surfacing it as a checked row,
    /// creating it if it's brand new. Shared by the "New list…" prompt, the
    /// search field's Return key, and the "New list “…”" row.
    ///
    /// A name that already exists (in any case) selects that list rather than
    /// adding a near-duplicate row: the server resolves lists by name, so two
    /// spellings of the same list would file into one anyway. The search is
    /// cleared afterwards so the row you just checked is visible in the list.
    private func addList(named rawName: String) {
        let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }

        let listName = names.first { $0.caseInsensitiveCompare(name) == .orderedSame } ?? name
        if !names.contains(listName) { names.append(listName) }
        if !selected.contains(listName) {
            selected.append(listName)
            onSelectionChanged?(selected)
        }
        clearSearch()
    }

    private func promptForNewList() {
        let alert = UIAlertController(title: "New list", message: nil, preferredStyle: .alert)
        alert.addTextField { $0.placeholder = "List name"; $0.autocapitalizationType = .sentences }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        alert.addAction(UIAlertAction(title: "Add", style: .default) { [weak self, weak alert] _ in
            guard let name = alert?.textFields?.first?.text else { return }
            self?.addList(named: name)
        })
        present(alert, animated: true)
    }
}

/// A multi-select release picker pushed when the shared page mentions several
/// releases — the native twin of the web app's LinkPickerModal.
///
/// The server answered `409 ambiguous_link` instead of adding anything, so
/// nothing is saved until the user picks. Candidates are shown in the order
/// the payload sends them — the article's own, so a best-of list reads 30 → 1
/// — each as a compact `ReleaseCandidateCell`: cover, rank, title, artist.
/// Every row toggles a checkmark. A "Select all" row above them checks every
/// release not already in the library, or clears the lot when they're all
/// checked; it's left out entirely when every release is already there.
///
/// A candidate the server marks `inLibrary` reads "In your list", starts
/// unchecked and stays selectable — a hint, not a gate. The server skips those
/// and the toast reports how many. **Add** re-posts the link with the chosen
/// candidate ids and is disabled until at least one release is picked. Going
/// back returns to the compose form / list picker with the note, lists, and
/// reminder untouched — the next Add just asks the server again.
private final class ReleasePickerViewController: UITableViewController {
    /// Called with the selected candidate ids when the user taps Add.
    var onAdd: (([String]) -> Void)?

    private let message: String
    private let candidates: [ShareViewController.AmbiguousLinkResponse.Candidate]
    // Selection order is preserved so the posted ids match the tap order.
    private var selectedIds: [String] = []

    /// The candidates already in the library — the rows "Select all" leaves
    /// alone. They stay selectable by hand; the server skips them.
    private var premarkedIds: [String] {
        candidates.filter { $0.inLibrary == true }.map(\.candidateId)
    }

    /// The candidates "Select all" checks: every release not already in the
    /// library. Empty when the whole list is already saved, and then there's
    /// nothing for that row to offer, so it isn't shown.
    private var selectableIds: [String] {
        candidates.filter { $0.inLibrary != true }.map(\.candidateId)
    }

    /// Whether every row "Select all" can check is checked — the point at
    /// which its label turns to "Select none".
    private var allSelectableSelected: Bool {
        selectableIds.allSatisfy { selectedIds.contains($0) }
    }

    /// The longest edge of a row's cover thumbnail, in device pixels: the row's
    /// image area at this screen's scale. Read here, on the main thread, and
    /// handed to the loader — a download's completion handler must never go
    /// asking a view for its traits.
    private var artworkPixelSize: Int {
        let scale = traitCollection.displayScale
        return Int(ReleaseCandidateCell.artworkSide * (scale > 0 ? scale : 2))
    }

    private lazy var addButton = OTBTheme.addBarButton(target: self, action: #selector(didTapAdd))
    private let postingIndicator = PostingIndicator()
    private lazy var postingItem = UIBarButtonItem(customView: postingIndicator)
    private var isPosting = false

    init(message: String, candidates: [ShareViewController.AmbiguousLinkResponse.Candidate]) {
        self.message = message
        self.candidates = candidates
        super.init(style: .plain)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Releases"
        // Same Winamp black playlist treatment as the list picker.
        tableView.backgroundColor = OTBTheme.playlistBg
        tableView.separatorColor = OTBTheme.navyBorder
        tableView.tintColor = OTBTheme.accent // checkmark colour
        tableView.register(ReleaseCandidateCell.self, forCellReuseIdentifier: "candidate")

        // The server's "pick one or more" prompt, as a chrome banner above the
        // playlist so the sudden extra screen explains itself.
        let banner = UILabel()
        banner.text = message
        banner.font = OTBTheme.ui(13)
        banner.textColor = .black
        banner.numberOfLines = 0
        let bannerWrap = BeveledView(style: .raised, fill: OTBTheme.chromePanel)
        banner.translatesAutoresizingMaskIntoConstraints = false
        bannerWrap.addSubview(banner)
        NSLayoutConstraint.activate([
            banner.topAnchor.constraint(equalTo: bannerWrap.topAnchor, constant: 10),
            banner.bottomAnchor.constraint(equalTo: bannerWrap.bottomAnchor, constant: -10),
            banner.leadingAnchor.constraint(equalTo: bannerWrap.leadingAnchor, constant: 12),
            banner.trailingAnchor.constraint(equalTo: bannerWrap.trailingAnchor, constant: -12),
        ])
        bannerWrap.frame = CGRect(
            x: 0,
            y: 0,
            width: tableView.bounds.width,
            height: 1 // resized below once Auto Layout knows the text height
        )
        tableView.tableHeaderView = bannerWrap

        navigationItem.rightBarButtonItem = addButton
        addButton.isEnabled = false
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        sizeTableHeaderToFit()
    }

    /// While a post is in flight, swap Add for a spinner and lock the screen —
    /// including the back button, so the request can't be re-entered.
    func setPosting(_ posting: Bool, progress: String? = nil) {
        isPosting = posting
        tableView.isUserInteractionEnabled = !posting
        navigationItem.hidesBackButton = posting
        if posting {
            postingIndicator.start(progress)
            navigationItem.rightBarButtonItem = postingItem
        } else {
            postingIndicator.stop()
            navigationItem.rightBarButtonItem = addButton
            addButton.isEnabled = !selectedIds.isEmpty
        }
    }

    @objc private func didTapAdd() {
        guard !selectedIds.isEmpty else { return }
        onAdd?(selectedIds)
    }

    // Section 0: "Select all". Section 1: the candidates (checkmark = will be added).
    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        // No "Select all" row when every release is already in the library —
        // there'd be nothing for it to select.
        section == 0 ? (selectableIds.isEmpty ? 0 : 1) : candidates.count
    }

    /// Candidate rows are a fixed height — the cover plus its padding — so a
    /// thirty-release list scrolls steadily. The "Select all" row sizes itself.
    override func tableView(_ tableView: UITableView, heightForRowAt indexPath: IndexPath) -> CGFloat {
        indexPath.section == 1 ? ReleaseCandidateCell.rowHeight : UITableView.automaticDimension
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        if indexPath.section == 0 {
            let cell = tableView.dequeueReusableCell(withIdentifier: "selectAll")
                ?? UITableViewCell(style: .default, reuseIdentifier: "selectAll")
            cell.backgroundColor = .clear
            cell.textLabel?.font = OTBTheme.ui(14)
            cell.textLabel?.textColor = OTBTheme.accent
            cell.textLabel?.text = allSelectableSelected ? "Select none" : "Select all"
            cell.accessoryType = .none
            let highlight = UIView()
            highlight.backgroundColor = OTBTheme.playlistSelectedBg
            cell.selectedBackgroundView = highlight
            return cell
        }

        let candidate = candidates[indexPath.row]
        let reused = tableView.dequeueReusableCell(withIdentifier: "candidate", for: indexPath)
        let cell = reused as? ReleaseCandidateCell
            ?? ReleaseCandidateCell(style: .default, reuseIdentifier: "candidate")
        cell.configure(
            candidate,
            checked: selectedIds.contains(candidate.candidateId),
            artworkPixels: artworkPixelSize
        )
        return cell
    }

    /// Zebra-stripe the candidate rows, matching the playlist's alternating
    /// row backgrounds (--playlist-bg / --playlist-bg-alt).
    override func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
        guard indexPath.section == 1 else {
            cell.backgroundColor = OTBTheme.playlistBg
            return
        }
        cell.backgroundColor = indexPath.row.isMultiple(of: 2) ? OTBTheme.playlistBg : OTBTheme.playlistBgAlt
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)

        if indexPath.section == 0 {
            // Toggle between everything and nothing. "Everything" is every
            // release not already in the library; a premarked row the user
            // ticked by hand stays ticked.
            if allSelectableSelected {
                selectedIds = []
            } else {
                let handPicked = selectedIds.filter { premarkedIds.contains($0) }
                selectedIds = handPicked + selectableIds
            }
            tableView.reloadData()
            addButton.isEnabled = !selectedIds.isEmpty && !isPosting
            return
        }

        toggle(candidates[indexPath.row].candidateId)
        tableView.reloadRows(at: [indexPath], with: .none)
        // The "Select all" label flips to "Select none" once every row it can
        // check is checked.
        tableView.reloadSections(IndexSet(integer: 0), with: .none)
    }

    /// Add or remove a candidate id from the selection and re-gate Add.
    private func toggle(_ id: String) {
        if let index = selectedIds.firstIndex(of: id) {
            selectedIds.remove(at: index)
        } else {
            selectedIds.append(id)
        }
        addButton.isEnabled = !selectedIds.isEmpty && !isPosting
    }
}

/// One release in the release picker, laid out like a Winamp playlist row: a
/// square cover thumbnail in a sunken navy well, the entry's rank as the
/// article prints it ("30."), and the title over the artist. A fixed height,
/// so a thirty-entry best-of list still reads on a small phone.
///
/// Title and artist are shown verbatim — a glyph title stays a glyph. A cover
/// the page didn't offer, or one that fails to load, leaves a dim note glyph
/// in the well rather than an empty gap. Artwork arrives asynchronously, and a
/// token bumped on every configure and reuse keeps a recycled cell from
/// showing the cover of the row it held before.
private final class ReleaseCandidateCell: UITableViewCell {
    /// The thumbnail well's side, and the square image area inside its bevel.
    fileprivate static let wellSide: CGFloat = 44
    fileprivate static let artworkSide: CGFloat = 40
    /// Height of a candidate row: the well with 8pt above and below it.
    fileprivate static let rowHeight: CGFloat = wellSide + 16

    /// The cover's sunken well, filled with the app's navy.
    private let artworkWell = BeveledView(style: .field, fill: OTBTheme.navy)
    private let artworkView = UIImageView()
    /// Stands in for the cover whenever there isn't one to show.
    private let noteGlyph = UILabel()
    private let rankLabel = UILabel()
    private let titleLabel = UILabel()
    private let artistLabel = UILabel()
    /// The "In your list" mark.
    private let inLibraryBadge = InLibraryBadgeLabel()
    /// Identifies the row the cell is showing right now. A cover only lands
    /// here if the token it was requested with is still the current one.
    private var loadToken = 0

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)

        backgroundColor = .clear
        // Keep the pressed-row highlight in the Winamp blue rather than iOS grey.
        let highlight = UIView()
        highlight.backgroundColor = OTBTheme.playlistSelectedBg
        selectedBackgroundView = highlight

        // The cover fills the well inside its bevel, edge to edge. Hidden
        // until an image arrives; the note glyph shows in its place.
        artworkView.contentMode = .scaleAspectFill
        artworkView.clipsToBounds = true
        artworkView.isHidden = true
        noteGlyph.text = "♪"
        noteGlyph.font = OTBTheme.ui(18, bold: true)
        noteGlyph.textColor = OTBTheme.chromeDark
        noteGlyph.textAlignment = .center

        // The rank reads as a playlist's track number: mono, and right-aligned
        // so "9." and "30." end in the same column.
        rankLabel.font = OTBTheme.mono(12)
        rankLabel.textColor = OTBTheme.chromeDark
        rankLabel.textAlignment = .right

        titleLabel.font = OTBTheme.ui(14)
        titleLabel.textColor = OTBTheme.playlistText
        titleLabel.lineBreakMode = .byTruncatingTail

        artistLabel.font = OTBTheme.ui(11)
        artistLabel.textColor = OTBTheme.accent
        artistLabel.lineBreakMode = .byTruncatingTail

        // On a narrow phone the title gives way first, then the artist. The
        // rank keeps a column (see `rankColumn`), and the badge keeps its
        // size — it sets its own priorities.
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        artistLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        rankLabel.setContentHuggingPriority(.defaultHigh, for: .horizontal)

        let titleRow = UIStackView(arrangedSubviews: [rankLabel, titleLabel])
        titleRow.axis = .horizontal
        titleRow.spacing = 6
        // Baselines, not centres: the rank's smaller type would otherwise sit
        // a pixel low against the title.
        titleRow.alignment = .firstBaseline

        let artistRow = UIStackView(arrangedSubviews: [artistLabel, inLibraryBadge])
        artistRow.axis = .horizontal
        artistRow.spacing = 8
        artistRow.alignment = .center

        let textColumn = UIStackView(arrangedSubviews: [titleRow, artistRow])
        textColumn.axis = .vertical
        textColumn.spacing = 2

        // Glyph first, cover above it: whichever is visible is what the well shows.
        artworkWell.addSubview(noteGlyph)
        artworkWell.addSubview(artworkView)
        contentView.addSubview(artworkWell)
        contentView.addSubview(textColumn)
        let decorative: [UIView] = [
            artworkWell, artworkView, noteGlyph, rankLabel, titleLabel, artistLabel, inLibraryBadge,
        ]
        for view in decorative + [titleRow, artistRow, textColumn] {
            view.translatesAutoresizingMaskIntoConstraints = false
        }

        let margins = contentView.layoutMarginsGuide
        let bevel = artworkWell.bevelWidth
        // "9." and "30." share a column. The minimum sits above the label's
        // hugging but below required, because a hidden arranged subview is
        // pinned to zero width at full priority and a required minimum here
        // would fight it.
        let rankColumn = rankLabel.widthAnchor.constraint(greaterThanOrEqualToConstant: 30)
        rankColumn.priority = UILayoutPriority(800)
        NSLayoutConstraint.activate([
            artworkWell.leadingAnchor.constraint(equalTo: margins.leadingAnchor),
            artworkWell.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            artworkWell.widthAnchor.constraint(equalToConstant: Self.wellSide),
            artworkWell.heightAnchor.constraint(equalToConstant: Self.wellSide),
            artworkWell.topAnchor.constraint(greaterThanOrEqualTo: contentView.topAnchor, constant: 8),
            artworkWell.bottomAnchor.constraint(lessThanOrEqualTo: contentView.bottomAnchor, constant: -8),

            textColumn.leadingAnchor.constraint(equalTo: artworkWell.trailingAnchor, constant: 10),
            textColumn.trailingAnchor.constraint(equalTo: margins.trailingAnchor),
            textColumn.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
            textColumn.topAnchor.constraint(greaterThanOrEqualTo: contentView.topAnchor, constant: 8),

            // The cover fills the well inside its bevel.
            artworkView.topAnchor.constraint(equalTo: artworkWell.topAnchor, constant: bevel),
            artworkView.bottomAnchor.constraint(equalTo: artworkWell.bottomAnchor, constant: -bevel),
            artworkView.leadingAnchor.constraint(equalTo: artworkWell.leadingAnchor, constant: bevel),
            artworkView.trailingAnchor.constraint(equalTo: artworkWell.trailingAnchor, constant: -bevel),
            noteGlyph.centerXAnchor.constraint(equalTo: artworkWell.centerXAnchor),
            noteGlyph.centerYAnchor.constraint(equalTo: artworkWell.centerYAnchor),

            rankColumn,
        ])

        // VoiceOver reads the row as one element — see `configure`. On their
        // own the cover, the glyph and the labels are decoration, and so is
        // the cell's built-in label, which this row never uses.
        isAccessibilityElement = true
        for view in decorative {
            view.isAccessibilityElement = false
        }
        textLabel?.isAccessibilityElement = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    /// Fills the row from a candidate. `artworkPixels` is the longest edge of
    /// the row's thumbnail in device pixels, decided by the picker on the main
    /// thread and passed down rather than read off a view later.
    func configure(
        _ candidate: ShareViewController.AmbiguousLinkResponse.Candidate,
        checked: Bool,
        artworkPixels: Int
    ) {
        accessoryType = checked ? .checkmark : .none

        // The rank as the article prints it: "30." An unranked entry has no
        // column, and the title moves up to the cover.
        rankLabel.text = candidate.rank.map { "\($0)." }
        rankLabel.isHidden = candidate.rank == nil

        // Verbatim, whatever glyphs they use.
        titleLabel.text = candidate.title
        artistLabel.text = candidate.artist
        artistLabel.isHidden = (candidate.artist ?? "").isEmpty

        // Already in the library is a mark, not a gate: the row stays
        // selectable, and the server skips it if picked.
        let inLibrary = candidate.inLibrary == true
        inLibraryBadge.isHidden = !inLibrary

        // Rank, title, artist and the mark in one utterance, with "selected"
        // once the row is checked.
        var spoken: [String] = []
        if let rank = candidate.rank { spoken.append("Number \(rank)") }
        spoken.append(candidate.title)
        if let artist = candidate.artist, !artist.isEmpty { spoken.append(artist) }
        if inLibrary { spoken.append("In your list") }
        accessibilityLabel = spoken.joined(separator: ", ")
        accessibilityTraits = checked ? [.button, .selected] : [.button]

        loadArtwork(from: candidate.artworkUrl, pixels: artworkPixels)
    }

    /// A reused cell is about to show another row: whatever cover it was
    /// waiting on is no longer its business.
    override func prepareForReuse() {
        super.prepareForReuse()
        loadToken += 1
        showPlaceholder()
    }

    /// Starts — or joins — the fetch for this row's cover. The token makes the
    /// result land only in the cell as it's configured right now.
    private func loadArtwork(from artworkUrl: String?, pixels: Int) {
        loadToken += 1
        let token = loadToken
        showPlaceholder()

        guard let artworkUrl, let url = URL(string: artworkUrl) else { return }
        ArtworkLoader.shared.load(url: url, maxPixelSize: pixels) { [weak self] image in
            // A reused or reconfigured cell is showing some other row by now.
            guard let self, self.loadToken == token, let image else { return }
            self.show(image)
        }
    }

    private func showPlaceholder() {
        artworkView.image = nil
        artworkView.isHidden = true
        noteGlyph.isHidden = false
    }

    private func show(_ image: UIImage) {
        artworkView.image = image
        artworkView.isHidden = false
        noteGlyph.isHidden = true
    }
}

/// The "In your list" mark on a release the library already holds: the web
/// app's LED badge in miniature — bold LED-green type on navy, inside a navy
/// hairline.
///
/// A label with its own padding rather than a label inside a plain container:
/// with an intrinsic size it lays out in a stack view like any other label,
/// and it never stretches — the artist line beside it gives way instead.
private final class InLibraryBadgeLabel: UILabel {
    private let insets = UIEdgeInsets(top: 1, left: 4, bottom: 1, right: 4)

    init() {
        super.init(frame: .zero)
        text = "In your list"
        font = OTBTheme.ui(10, bold: true)
        textColor = OTBTheme.ledGreen
        backgroundColor = OTBTheme.navy
        layer.borderWidth = 1
        layer.borderColor = OTBTheme.navyBorder.cgColor
        // Hugging only. The compression resistance stays at its default on
        // purpose: the stack view collapses a hidden arranged subview with a
        // full-priority "zero width" constraint, which a required resistance
        // would fight.
        setContentHuggingPriority(.required, for: .horizontal)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    /// The text plus its padding, so the badge hugs its words.
    override var intrinsicContentSize: CGSize {
        let size = super.intrinsicContentSize
        return CGSize(
            width: size.width + insets.left + insets.right,
            height: size.height + insets.top + insets.bottom
        )
    }

    override func drawText(in rect: CGRect) {
        super.drawText(in: rect.inset(by: insets))
    }
}

/// Fetches and caches the cover thumbnails the release picker shows.
///
/// A share extension runs under a hard memory cap, so nothing here ever holds
/// a decoded full-size cover — or even one cover's bytes in memory: each
/// download lands in a temp file that ImageIO reads straight from disk with a
/// maximum pixel size, decoding only the thumbnail a row needs — a 1600px
/// sleeve costs what a 120px one does — and only that thumbnail is kept, in a
/// bounded `NSCache` that also gives way under memory pressure.
///
/// A URL several rows share is fetched once, and only a few covers download at
/// a time so a thirty-entry list never queues thirty fetches against the
/// socket. A cover that fails leaves its row on the placeholder and affects no
/// other. Pinned to the main actor: every method runs on the main queue, and
/// the compiler now knows it too.
@MainActor
private final class ArtworkLoader {
    /// One loader for the whole extension — a cache only pays off when every
    /// row shares it.
    static let shared = ArtworkLoader()

    /// Downloads in flight at once. The bytes stream to temp files rather
    /// than buffer in memory, so this caps the network and decode work, not
    /// the memory — which barely moves whatever the cover's size.
    private let maxConcurrentLoads = 4

    /// Decoded thumbnails by cache key — tens of kilobytes each, and capped in
    /// count, so the cache stays small however long the list.
    private let cache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 100
        return cache
    }()

    /// One download, and the rows waiting on it.
    private final class Load {
        let url: URL
        let maxPixelSize: Int
        var completions: [(UIImage?) -> Void]

        init(url: URL, maxPixelSize: Int, completion: @escaping (UIImage?) -> Void) {
            self.url = url
            self.maxPixelSize = maxPixelSize
            self.completions = [completion]
        }
    }

    /// Loads by cache key: downloading now, or waiting for a free slot.
    private var loads: [String: Load] = [:]
    /// Keys waiting for a slot, oldest first.
    private var backlog: [String] = []
    private var active = 0
    /// Covers whose fetch the server refused (a 4xx — dead link, hotlink
    /// block). Asked for once, not again as its row scrolls back into view;
    /// each entry gives way after a short wait, because a 403 can be a
    /// rate limit that passes rather than a permanent refusal. Transport
    /// failures and 5xx are never recorded here: they may simply heal.
    private var failed: Set<String> = []

    /// Hands `completion` a cover thumbnail: at once when it's cached, later
    /// when it has to be fetched, and nil when the URL isn't one we'll fetch
    /// or the download failed. Main queue only.
    func load(url: URL, maxPixelSize: Int, completion: @escaping (UIImage?) -> Void) {
        // The shared page names this URL, so treat it as untrusted: only an
        // https address is fetched — ATS refuses plain http to arbitrary
        // hosts anyway, so accepting http here would build a retry loop
        // against a wall — and never a file or data URL. Nothing of ours
        // (no ingest key) travels with the request.
        guard let scheme = url.scheme?.lowercased(), scheme == "https" else {
            completion(nil)
            return
        }

        let key = cacheKey(url: url, maxPixelSize: maxPixelSize)
        if let image = cache.object(forKey: key as NSString) {
            completion(image)
            return
        }
        if failed.contains(key) {
            completion(nil)
            return
        }
        if let existing = loads[key] {
            // Already on its way for another row: this one just waits with it.
            existing.completions.append(completion)
            return
        }

        loads[key] = Load(url: url, maxPixelSize: maxPixelSize, completion: completion)
        backlog.append(key)
        startNextLoads()
    }

    /// Starts downloads until `maxConcurrentLoads` are in flight.
    private func startNextLoads() {
        while active < maxConcurrentLoads, let key = backlog.first {
            backlog.removeFirst()
            guard let load = loads[key] else { continue }
            active += 1

            // Plain values, not the `Load`, cross into the download's queue.
            let url = load.url
            let maxPixelSize = load.maxPixelSize
            var request = URLRequest(url: url)
            request.timeoutInterval = 15
            URLSession.shared.downloadTask(with: request) { tempURL, response, _ in
                // The bytes never enter memory: they land in a temp file that
                // ImageIO reads straight from disk, decoding at thumbnail
                // size. Only a real 2xx body can be cover art — an error
                // page is never handed to ImageIO here. The whole class runs
                // inside a share extension under a hard memory cap, and the
                // URL being fetched is one a shared page named.
                var image: UIImage?
                if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
                   let tempURL,
                   let source = CGImageSourceCreateWithURL(
                       tempURL as CFURL,
                       [kCGImageSourceShouldCache: false] as CFDictionary
                   ) {
                    let options: [CFString: Any] = [
                        kCGImageSourceCreateThumbnailFromImageAlways: true, // the image itself, not an embedded preview
                        kCGImageSourceCreateThumbnailWithTransform: true, // honour the file's orientation
                        kCGImageSourceShouldCacheImmediately: true, // decode now, off the main thread
                        kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
                    ]
                    if let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
                        image = UIImage(cgImage: cgImage)
                    }
                }
                let statusCode = (response as? HTTPURLResponse)?.statusCode
                if let tempURL { try? FileManager.default.removeItem(at: tempURL) }
                DispatchQueue.main.async { [weak self] in
                    self?.finish(key: key, image: image, statusCode: statusCode)
                }
            }.resume()
        }
    }

    /// A download's result, on the main queue: cache it, tell every row that
    /// was waiting, and let the next download start. `statusCode` is the
    /// download's HTTP answer, when it got one at all.
    private func finish(key: String, image: UIImage?, statusCode: Int?) {
        // A started download always held a slot, so free it before anything
        // else — even when its record has already gone, which would otherwise
        // wedge the loader with every later cover stuck in the backlog.
        active -= 1
        guard let load = loads.removeValue(forKey: key) else {
            // The record is already gone — nothing to report to — but the
            // slot it held is now free, so keep the queue moving or every
            // later cover stays stuck in the backlog.
            startNextLoads()
            return
        }
        if let image {
            cache.setObject(image, forKey: key as NSString, cost: Self.cost(of: image))
        } else if let statusCode, (400...499).contains(statusCode) {
            failed.insert(key)
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
                self?.failed.remove(key)
            }
        }
        for completion in load.completions {
            completion(image)
        }
        startNextLoads()
    }

    /// The cache key carries the pixel size too: a thumbnail decoded for one
    /// screen scale must not be reused at another.
    private func cacheKey(url: URL, maxPixelSize: Int) -> String {
        "\(maxPixelSize)|\(url.absoluteString)"
    }

    /// A thumbnail's memory footprint, for the cache's cost accounting.
    private static func cost(of image: UIImage) -> Int {
        guard let cgImage = image.cgImage else { return 1 }
        return cgImage.bytesPerRow * cgImage.height
    }
}

// MARK: - Windows 98 / Winamp styling
//
// The web app (src/styles/main.css) is a deliberate Windows 98 + Winamp skin:
// silver-chrome surfaces, a teal desktop, a blue title bar, a black Winamp
// playlist, 2px two-tone 3D bevels, zero corner radius, and hard offset shadows.
// This extension is native UIKit with no access to that stylesheet, so we mirror
// the same design tokens here in code and apply them to the share sheet.

/// The app's palette and fonts, mirrored from the `:root` tokens in main.css.
enum OTBTheme {
    static let chrome = UIColor(rgb: 0xC0C0C0)       // --chrome: primary surface
    static let chromeLight = UIColor(rgb: 0xDFDFDF)  // --chrome-light: hover
    static let chromeWhite = UIColor.white           // --chrome-white
    static let chromeDark = UIColor(rgb: 0x808080)   // --chrome-dark
    static let chromeDarker = UIColor(rgb: 0x404040) // --chrome-darker: shadow edge
    static let chromePanel = UIColor(rgb: 0xD4D0C8)  // --chrome-panel: warm toolbar grey
    static let desktop = UIColor(rgb: 0x008080)      // teal desktop background
    static let titleBarStart = UIColor(rgb: 0x000080) // --title-bar gradient stops
    static let titleBarMid = UIColor(rgb: 0x1084D0)
    static let titleBarEnd = UIColor(rgb: 0x4DB0E8)
    static let playlistBg = UIColor.black            // --playlist-bg
    static let playlistBgAlt = UIColor(rgb: 0x06060E) // --playlist-bg-alt (zebra)
    static let playlistText = UIColor(rgb: 0xADC8FF) // --playlist-text
    static let playlistSelectedBg = UIColor(rgb: 0x225FA8) // --playlist-selected-bg
    static let accent = UIColor(rgb: 0x6699FF)       // --accent: electric blue
    static let winBlue = UIColor(rgb: 0x225FA8)      // --win-blue: menu/selection highlight
    static let navy = UIColor(rgb: 0x001033)         // --navy
    static let navyBorder = UIColor(rgb: 0x224499)   // --navy-border
    static let ledGreen = UIColor(rgb: 0x00FF41)     // --led-green
    static let starGold = UIColor(rgb: 0xC8A000)     // --star-gold: lit rating stars

    /// UI chrome type. The web uses Tahoma; iOS doesn't ship it, so we use
    /// Verdana — the same designer's near-identical face, bundled on every device.
    static func ui(_ size: CGFloat, bold: Bool = false) -> UIFont {
        UIFont(name: bold ? "Verdana-Bold" : "Verdana", size: size)
            ?? .systemFont(ofSize: size, weight: bold ? .bold : .regular)
    }

    /// Mono/terminal type for URLs and the toast — the web's Share Tech Mono
    /// stand-in, using Courier New (also always present on iOS).
    static func mono(_ size: CGFloat) -> UIFont {
        UIFont(name: "CourierNewPSMT", size: size)
            ?? .monospacedSystemFont(ofSize: size, weight: .regular)
    }

    /// A horizontal title-bar gradient (navy → blue → light blue) rendered to an
    /// image so it can back a `UINavigationBarAppearance`. Wide so it stretches
    /// cleanly to any bar width while keeping the 0 / 0.7 / 1 colour stops.
    static func titleBarImage() -> UIImage {
        let size = CGSize(width: 1024, height: 44)
        return UIGraphicsImageRenderer(size: size).image { ctx in
            let colors = [titleBarStart.cgColor, titleBarMid.cgColor, titleBarEnd.cgColor] as CFArray
            guard let gradient = CGGradient(
                colorsSpace: CGColorSpaceCreateDeviceRGB(),
                colors: colors,
                locations: [0, 0.7, 1]
            ) else { return }
            ctx.cgContext.drawLinearGradient(
                gradient,
                start: .zero,
                end: CGPoint(x: size.width, y: 0),
                options: []
            )
        }
    }

    /// Applies the blue title-bar look to a navigation bar: gradient background,
    /// white bold Verdana title, white bar-button items.
    static func styleTitleBar(_ navigationBar: UINavigationBar) {
        let appearance = UINavigationBarAppearance()
        appearance.configureWithOpaqueBackground()
        appearance.backgroundImage = titleBarImage()
        appearance.shadowColor = .black
        appearance.titleTextAttributes = [
            .foregroundColor: UIColor.white,
            .font: ui(15, bold: true),
        ]
        // Spell the colour out rather than leaning on the bar's tint: the share
        // extension inherits the system tint, so a bar button left to itself can
        // come out in whatever colour that happens to be.
        let buttonText: [NSAttributedString.Key: Any] = [
            .font: ui(14),
            .foregroundColor: UIColor.white,
        ]
        appearance.buttonAppearance.normal.titleTextAttributes = buttonText

        navigationBar.standardAppearance = appearance
        navigationBar.scrollEdgeAppearance = appearance
        navigationBar.compactAppearance = appearance
        navigationBar.tintColor = .white
    }

    /// The "Add" button shared by the compose form and both pickers: the web
    /// app's `.btn`, a silver Windows 98 push button with a black Verdana label.
    ///
    /// Styled bar items are a dead end here. A `.done` item is drawn as a filled
    /// button tinted by the inherited system tint (which painted Add as a red
    /// pill), and iOS 26 draws even a `.plain` title inside a glass capsule that
    /// swallows the white label against the blue gradient — the washed-out pill
    /// this replaced. Drawing our own button keeps the contrast ours to control.
    static func addBarButton(target: Any?, action: Selector) -> UIBarButtonItem {
        BeveledBarButtonItem(title: "Add", target: target, action: action)
    }
}

extension UIColor {
    /// Builds an opaque colour from a 0xRRGGBB literal, matching how the CSS
    /// tokens are written, so the palette reads the same in both places.
    convenience init(rgb: UInt32) {
        self.init(
            red: CGFloat((rgb >> 16) & 0xFF) / 255,
            green: CGFloat((rgb >> 8) & 0xFF) / 255,
            blue: CGFloat(rgb & 0xFF) / 255,
            alpha: 1
        )
    }
}

/// The three Windows 98 bevel states. Each is a 2px border whose top+left edges
/// are one tone and bottom+right edges the opposite, faking a 3D light source.
enum BevelStyle {
    case raised // buttons, windows, panels: light top-left, dark bottom-right
    case sunken // pressed controls: dark top-left, light bottom-right
    case field  // sunken wells (inputs, list rows): grey top-left, white bottom-right
}

/// A flat-filled view that draws a Windows 98 two-tone bevel around its edge.
///
/// UIKit has no built-in for this: `CALayer.borderColor` is a single colour, but
/// the whole retro look depends on adjacent edges being *different* colours. So we
/// draw it ourselves in `draw(_:)`. Subclassed by `PressableBeveledView`.
class BeveledView: UIView {
    var style: BevelStyle { didSet { setNeedsDisplay() } }
    var fill: UIColor { didSet { setNeedsDisplay() } }
    /// Bevel thickness in points (the web uses 2px).
    var bevelWidth: CGFloat = 2 { didSet { setNeedsDisplay() } }

    init(style: BevelStyle = .raised, fill: UIColor = OTBTheme.chrome) {
        self.style = style
        self.fill = fill
        super.init(frame: .zero)
        backgroundColor = .clear
        isOpaque = false
        contentMode = .redraw // re-run draw(_:) whenever Auto Layout resizes us
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    /// The two edge tones for the current style: `light` paints the top + left
    /// edges, `dark` paints the bottom + right edges.
    var edgeColors: (light: UIColor, dark: UIColor) {
        switch style {
        case .raised: return (OTBTheme.chromeWhite, OTBTheme.chromeDarker)
        case .sunken: return (OTBTheme.chromeDarker, OTBTheme.chromeWhite)
        case .field:  return (OTBTheme.chromeDark, OTBTheme.chromeWhite)
        }
    }

    override func draw(_ rect: CGRect) {
        guard let ctx = UIGraphicsGetCurrentContext() else { return }
        let (light, dark) = edgeColors
        let w = bevelWidth

        // 1. Fill the interior.
        ctx.setFillColor(fill.cgColor)
        ctx.fill(bounds)

        // 2. Light top + left edges.
        ctx.setFillColor(light.cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: bounds.width, height: w))          // top
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: bounds.height))         // left

        // 3. Dark bottom + right edges.
        ctx.setFillColor(dark.cgColor)
        ctx.fill(CGRect(x: 0, y: bounds.height - w, width: bounds.width, height: w))  // bottom
        ctx.fill(CGRect(x: bounds.width - w, y: 0, width: w, height: bounds.height))  // right
    }
}

/// A beveled panel that behaves like a Windows 98 button: it "pushes in" while
/// held (bevel flips raised → sunken), springs back on release, and fires `onTap`
/// only when the touch lifts inside its bounds — same feel as the web app's
/// raised controls, which invert their bevel on `:active`.
final class PressableBeveledView: BeveledView {
    var onTap: (() -> Void)?
    /// The look when not being pressed, restored on release/cancel.
    private let restingStyle: BevelStyle

    override init(style: BevelStyle = .raised, fill: UIColor = OTBTheme.chrome) {
        self.restingStyle = style
        super.init(style: style, fill: fill)
        isUserInteractionEnabled = true
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        style = .sunken
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        style = restingStyle
        if let point = touches.first?.location(in: self), bounds.contains(point) {
            onTap?()
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        style = restingStyle
    }
}

/// A Windows 98 push button for the title bar: silver chrome fill, two-tone
/// bevel and a black Verdana label — the web app's `.btn`. Raised at rest, the
/// bevel inverted while pressed, and dimmed when disabled — the same three
/// states the stylesheet gives `.btn`.
final class Win98BarButton: UIControl {
    private let bevel = BeveledView(style: .raised, fill: OTBTheme.chrome)
    private let label = UILabel()

    init(title: String) {
        super.init(frame: .zero)
        label.text = title
        label.font = OTBTheme.ui(14, bold: true)
        label.textColor = .black
        bevel.translatesAutoresizingMaskIntoConstraints = false
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(bevel)
        addSubview(label)
        NSLayoutConstraint.activate([
            bevel.topAnchor.constraint(equalTo: topAnchor),
            bevel.bottomAnchor.constraint(equalTo: bottomAnchor),
            bevel.leadingAnchor.constraint(equalTo: leadingAnchor),
            bevel.trailingAnchor.constraint(equalTo: trailingAnchor),
            label.centerXAnchor.constraint(equalTo: centerXAnchor),
            label.centerYAnchor.constraint(equalTo: centerYAnchor),
            label.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 12),
            label.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -12),
        ])

        isAccessibilityElement = true
        accessibilityTraits = .button
        accessibilityLabel = title

        // The bevel must not take the touch. It covers the whole control, and
        // a plain UIView subview is hit-tested before its control parent — a
        // UIControl never fires for a touch delivered to another view, so with
        // interaction left on, every tap landed on the bevel and Add did
        // nothing. (The label is already non-interactive by default.)
        bevel.isUserInteractionEnabled = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var isHighlighted: Bool {
        didSet { bevel.style = isHighlighted ? .sunken : .raised }
    }

    /// The web's `.btn:disabled`: the same face dimmed, never a different colour.
    override var isEnabled: Bool {
        didSet { alpha = isEnabled ? 1 : 0.35 }
    }

    /// A bar button item sizes its custom view from this — the 12pt side padding
    /// is what makes the chrome wide enough to tap without bloating the bar.
    override var intrinsicContentSize: CGSize {
        let text = label.intrinsicContentSize
        return CGSize(width: text.width + 24, height: text.height + 10)
    }
}

/// A bar item showing a `Win98BarButton` as its custom view. The item does the
/// gating (`isEnabled`) and forwards it to the drawn button — a bar item dims
/// styled titles itself but leaves custom views alone.
final class BeveledBarButtonItem: UIBarButtonItem {
    private let button: Win98BarButton

    init(title: String, target: Any?, action: Selector) {
        button = Win98BarButton(title: title)
        super.init()
        customView = button
        // iOS 26 draws its Liquid Glass capsule behind every bar item, custom
        // views included — it wrapped the chrome button in a bulging
        // translucent pill that clipped against the screen edge. The button's
        // own silver face is the whole point, so opt the item out.
        hidesSharedBackground = true
        button.addTarget(target, action: action, for: .touchUpInside)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var isEnabled: Bool {
        didSet { button.isEnabled = isEnabled }
    }
}
