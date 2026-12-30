<script lang="ts">
  import { beforeNavigate, goto, replaceState } from "$app/navigation";
  import { page } from "$app/state";
  import { onMount } from "svelte";
  import type { ItemSuggestion, ListenStatus, MusicItemFull, StackWithCount } from "../../../domain/types";
  import { buildContextKey, buildMusicItemFilters } from "../../ui/logic/music-list";
  import {
    buildListHref,
    buildListSearch,
    buildReleaseHref,
    buildStackPath,
    isDefaultListViewState,
    parseListViewState,
    stackIdFromListPath,
    type ListViewState,
  } from "../../ui/logic/list-url";
  import { parseLaunchAction } from "../../ui/logic/launch-action";
  import { storedToStarRating } from "../../../domain/rating";
  import type { RatingSettings } from "../../../app/settings";
  import { addFormMachine } from "../../ui/state/add-form-machine";
  import { appMachine } from "../../ui/state/app-machine";
  import { cachedListItems, rememberListView } from "../../ui/state/list-view-cache";
  import {
    buildPrimaryFeedHref,
    buildPrimaryFeedTitle,
    buildStackFeedHref,
    buildStackFeedTitle,
    PRIMARY_FEEDS,
  } from "../../../domain/rss";
  import { api } from "../api";
  import { useMachine } from "../use-machine.svelte";
  import AddForm from "./AddForm.svelte";
  import AddLoadingOverlay from "./AddLoadingOverlay.svelte";
  import BrowseControls from "./BrowseControls.svelte";
  import DuplicateWarningModal from "./DuplicateWarningModal.svelte";
  import LinkPickerModal from "./LinkPickerModal.svelte";
  import MusicList from "./MusicList.svelte";
  import StackBar from "./StackBar.svelte";
  import StackManagePanel from "./StackManagePanel.svelte";
  import SuggestionPickerModal from "./SuggestionPickerModal.svelte";

  let {
    data,
  }: {
    data: {
      items: MusicItemFull[];
      stacks: StackWithCount[];
      stackId: number | null;
      /** The server capped the SSR item list; the full list arrives on mount. */
      itemsTruncated?: boolean;
      /** From the root layout — the star scale the pages paint with. */
      rating: RatingSettings;
    };
  } = $props();

  // The machine is seeded from the URL once per page instance; from then on
  // machine context is the source of truth and the URL follows it (see the sync
  // effects below). The URL is read in full — scope *and* browsing state — so
  // that arriving from anywhere (a back button, a shared link, a cold load)
  // reproduces the same view.
  // svelte-ignore state_referenced_locally
  const initialStackId = stackIdFromListPath(page.url.pathname);
  // svelte-ignore state_referenced_locally
  const initialView = parseListViewState(page.url.searchParams, initialStackId);
  // What the home screen asked for on the way in (the iOS Listen widget, or the
  // app icon's long-press quick action), read before the URL sync below
  // rewrites the address bar without it.
  // svelte-ignore state_referenced_locally
  const launchAction = parseLaunchAction(page.url.searchParams);

  // The payload only covers the default view of the scope it was loaded for,
  // so anything else needs a refetch as soon as we hydrate. (Every mount also
  // refetches the list once via APP_READY, so a capped SSR payload or a
  // cached shell catches up with the full, fresh list.)
  // svelte-ignore state_referenced_locally
  const needsListRefresh =
    initialStackId !== data.stackId || !isDefaultListViewState(initialView, initialStackId);

  // The view the address bar describes, in the same shape `listHref` builds, so
  // it can key the view cache below.
  // svelte-ignore state_referenced_locally
  const initialHref = page.url.pathname + buildListSearch(initialView, initialStackId);
  // Returning to a view we've already shown (back from a release page, browser
  // back/forward): paint its items straight away instead of the server's
  // default view. The refetch below still runs, so the data stays fresh.
  // svelte-ignore state_referenced_locally
  const rememberedItems = needsListRefresh ? cachedListItems(initialHref) : undefined;

  // svelte-ignore state_referenced_locally
  const app = useMachine(appMachine, {
    input: {
      stacks: data.stacks,
      currentStack: initialStackId,
      currentFilter: initialView.filter,
      searchQuery: initialView.search,
      // A URL carrying ?sort=star-rating must not sort by ratings that are
      // switched off — fall back to the default view order.
      currentSort:
        initialView.sort === "star-rating" && !data.rating.enabled
          ? "date-added"
          : initialView.sort,
      currentSortDirection: initialView.sortDirection,
      needsListRefresh,
    },
  });
  const form = useMachine(addFormMachine, { input: { api } });

  const ctx = $derived(app.snapshot.context);

  // svelte-ignore state_referenced_locally
  let items = $state(rememberedItems ?? data.items);
  // True while the items on screen are the capped SSR payload (cleared by the
  // first successful refresh), so a failed refresh can say whether the list is
  // incomplete or just not refreshed.
  // svelte-ignore state_referenced_locally
  let itemsCapped = $state(Boolean(data.itemsTruncated) && !rememberedItems);
  let listRefreshFailed = $state(false);
  let childStacks = $state<Array<{ id: number; name: string; item_count: number }>>([]);

  let suggestions = $state<ItemSuggestion[]>([]);
  let suggestionSourceId = $state<number | null>(null);

  let addFormComponent: AddForm | undefined = $state();

  const breadcrumbs = $derived(
    ctx.currentStack !== null ? buildBreadcrumbTrail(ctx.currentStack, ctx.stacks) : [],
  );

  const orderLocked = $derived(
    ctx.searchQuery.trim().length > 0 ||
      ctx.currentSort !== "date-added" ||
      ctx.currentSortDirection !== "desc",
  );

  onMount(() => {
    app.send({ type: "APP_READY" });

    // Opened from the home screen's Listen shortcut — start recognising
    // straight away. That's the whole point of the shortcut: without it the
    // widget and the quick action would only open the app and leave the user
    // to find the Listen button while the record is still playing.
    if (launchAction === "listen") form.send({ type: "RECOGNIZE_CLICKED" });

    // Check for items that were moved back to to-listen by the reminder cron
    api
      .getPendingReminders()
      .then((reminderItems) => {
        if (reminderItems.length > 0) {
          app.send({ type: "REMINDERS_READY", itemIds: reminderItems.map((i) => i.id) });
        }
      })
      .catch(() => {
        // Non-critical — ignore failures silently
      });

    // A navigation starting means this view is being left: a pending
    // address-bar write is flushed onto the list's history entry (so the
    // search query isn't lost) and its callbacks cancelled, so nothing lands
    // on the page we're going to. Kit drops this callback when the component
    // goes away.
    beforeNavigate(flushAddressBarWrite);

    return () => {
      cancelAddressBarWrite();
      app.stop();
      form.stop();
    };
  });

  // ── List rendering (mirrors the old renderMusicListView) ──────────────────
  let renderedListVersion = 0;
  $effect(() => {
    const version = ctx.listVersion;
    if (version === renderedListVersion) return;
    renderedListVersion = version;
    void refreshList();
  });

  /**
   * How long the search query must stay quiet before the list refetches. The
   * address bar follows once the results are in — see `writeAddressBarAfterResults`.
   *
   * A debounce only batches a word when it outlasts the typist's own gaps, so
   * shortening this trades waiting against traffic rather than buying anything
   * outright: at 120 ms, seven keys 140 ms apart cost seven requests and about
   * a megabyte of JSON on a 2,000-release library — one request per keystroke,
   * not a batched word. The list does keep up as the user types, which is the
   * effect worth chasing; filtering the loaded list on the client would get it
   * without the traffic.
   */
  const SEARCH_SETTLE_MS = 250;

  // The query the list was last fetched (and the URL last written) with. A
  // keystroke debounces against it; every other refresh path stamps it in
  // `refreshList` because its fetch runs with the query in hand.
  let settledSearch = initialView.search;

  // The href `items` were fetched for, or null while they still belong to a
  // different view (the server's default payload under a non-default URL).
  // Only items that match their href may go into the view cache — mid-typing
  // and mid-refetch the address bar runs ahead of the cards.
  let itemsHref: string | null = needsListRefresh && !rememberedItems ? null : initialHref;

  // Aborts the in-flight list fetch whenever a newer view supersedes it, so a
  // slow early response can never clobber a later one.
  let listFetchAbort: AbortController | undefined;

  async function refreshList(): Promise<void> {
    settledSearch = ctx.searchQuery;
    // Stamp the view this fetch describes before awaiting: the context may
    // move on while the request is in flight.
    const href = listHref;
    listFetchAbort?.abort();
    const controller = new AbortController();
    listFetchAbort = controller;

    const filters = buildMusicItemFilters(
      ctx.currentFilter,
      ctx.currentStack,
      ctx.searchQuery,
      ctx.currentSort,
      ctx.currentSortDirection,
    );
    try {
      const result = await api.listMusicItems(filters, { signal: controller.signal });
      items = result.items;
      itemsHref = href;
      itemsCapped = false;
      listRefreshFailed = false;
    } catch (error) {
      // A superseded fetch aborting is expected. A real failure keeps the
      // current items on screen and flags the retry notice — the message
      // distinguishes a capped, incomplete list from stale-but-complete items.
      if (controller.signal.aborted) return;
      listRefreshFailed = true;
      console.error("Failed to refresh list:", error);
    }
  }

  // Keep the view cache holding what the screen shows, so leaving and coming
  // back can repaint it without waiting on a fetch. Re-runs when the items or
  // the href move; the `itemsHref` guard keeps stale cards out of it. `items`
  // is read before the guard so the effect subscribes to it even when the
  // first run writes nothing.
  $effect(() => {
    const href = listHref;
    const shown = items;
    if (href !== null && href === itemsHref) rememberListView(href, shown);
  });

  async function refreshChildStacks(): Promise<void> {
    childStacks = ctx.currentStack !== null ? await api.getStackChildren(ctx.currentStack) : [];
  }

  // ── Stack bar refresh ──────────────────────────────────────────────────────
  let renderedStackBarVersion = 0;
  $effect(() => {
    const version = ctx.stackBarVersion;
    if (version === renderedStackBarVersion) return;
    renderedStackBarVersion = version;
    void refreshStacks();
  });

  async function refreshStacks(): Promise<void> {
    const stacks = await api.listStacks();
    app.send({ type: "STACKS_LOADED", stacks });
  }

  // ── Child stacks ───────────────────────────────────────────────────────────
  // Child stacks change with the stack bar's data (scope moves, creations,
  // deletions, item counts) — not with the search query, which the list
  // filters client-side, so typing doesn't refetch them.
  let renderedChildStackScope: number | null | undefined;
  let renderedChildStackBarVersion = 0;
  $effect(() => {
    const scope = ctx.currentStack;
    const version = ctx.stackBarVersion;
    if (scope === renderedChildStackScope && version === renderedChildStackBarVersion) return;
    renderedChildStackScope = scope;
    renderedChildStackBarVersion = version;
    void refreshChildStacks();
  });

  // ── Search settle ──────────────────────────────────────────────────────────
  // Typing updates the machine (and so the input and the stack bar's own
  // client-side filter) immediately, but the two expensive reactions — the
  // list fetch and the address-bar replace — wait for the query to settle:
  // typing "radiohead" costs one request and one navigation, not one per
  // keystroke. The navigation then waits for the results, so it never holds
  // them up — see `writeAddressBarAfterResults`.
  $effect(() => {
    const query = ctx.searchQuery;
    if (query === settledSearch) return;
    const timer = setTimeout(() => {
      // Re-read at fire time: the query may have moved on, or another refresh
      // path may already have fetched with this one.
      if (ctx.searchQuery === settledSearch) return;
      // `finally`, not `then`: a failed fetch must still leave the address bar
      // describing the view the input shows.
      void refreshList().finally(() => writeAddressBarAfterResults(query));
    }, SEARCH_SETTLE_MS);
    return () => clearTimeout(timer);
  });

  /**
   * Bring the address bar up to date for `query` once its results are on
   * screen.
   *
   * The replace is a client-side navigation, and one costs the main thread in
   * proportion to the size of the list — about 40 ms at 270 cards, 170 ms at
   * 1,300. Sent as the request went out, it held the response up for all of
   * that: the list could not update until the navigation finished. So it runs
   * after the frame that paints the results. Called straight after the fetch
   * it lands before that frame instead, and puts part of its cost back in
   * front of the results.
   */
  // The pending address-bar write's frame and timer, and the query it is for.
  // Tracked so a navigation starting (a click through to a release, browser
  // back) or this component going away can flush or cancel it: left running,
  // it would replace the history entry of the page we navigated to, or race
  // that navigation.
  let addressBarFrame = 0;
  let addressBarTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingAddressBarQuery: string | null = null;

  function cancelAddressBarWrite(): void {
    cancelAnimationFrame(addressBarFrame);
    clearTimeout(addressBarTimer);
    pendingAddressBarQuery = null;
  }

  // Leaving the list with a search-URL write still pending: stamp the query
  // onto the list's history entry now, synchronously, so dropping the deferred
  // write doesn't lose it — browser back must land on the search results, not
  // the unfiltered list. replaceState updates the entry without starting a
  // navigation (a goto here would abort the one we're leaving on). syncedHref
  // is left for the URL→machine effect to reconcile when the entry is restored.
  function flushAddressBarWrite(): void {
    const query = pendingAddressBarQuery;
    if (query === null) return;
    cancelAddressBarWrite();
    if (ctx.searchQuery !== query) return;
    const href = listHref;
    if (href !== null) replaceState(href, page.state);
  }

  function writeAddressBarAfterResults(query: string): void {
    // A newer query took over while this one was in flight: its own settle
    // writes the address bar.
    if (ctx.searchQuery !== query) return;
    cancelAddressBarWrite();
    pendingAddressBarQuery = query;
    // A frame callback runs before its frame is painted; a timer set from
    // inside one runs after.
    addressBarFrame = requestAnimationFrame(() => {
      addressBarTimer = setTimeout(() => {
        // This write is happening now; a navigation from here on must not
        // flush it a second time.
        pendingAddressBarQuery = null;
        if (ctx.searchQuery !== query) return;
        // Read afresh: the view may have moved on since the request went out.
        const href = listHref;
        if (href !== null && href !== syncedHref) {
          navigateTo(href, { replace: true });
        }
      }, 0);
    });
  }

  // ── Stack selection & URL sync ─────────────────────────────────────────────
  //
  // The full browsing view (stack, filter, search, sort) lives in the URL so it
  // survives a trip to a release page and back. `syncedHref` is the last href
  // this component wrote; it tells the two effects below which side moved —
  // it is deliberately a plain `let` so writing it can't retrigger them.
  let syncedHref = page.url.pathname + page.url.search;

  const currentView = $derived<ListViewState>({
    filter: ctx.currentFilter,
    search: ctx.searchQuery,
    sort: ctx.currentSort,
    sortDirection: ctx.currentSortDirection,
  });

  /** The list path for the machine's stack scope, or null if we can't name it yet. */
  function listPathFor(stackId: number | null): string | null {
    if (stackId === null) return "/";
    const stack = ctx.stacks.find((s) => s.id === stackId);
    if (stack) return buildStackPath(stack.id, stack.name);
    // Stacks haven't loaded yet — only reuse the address bar if it already
    // points at this stack, otherwise we'd invent a wrong slug.
    return stackIdFromListPath(page.url.pathname) === stackId ? page.url.pathname : null;
  }

  const listPath = $derived(listPathFor(ctx.currentStack));

  /** The current view as a URL — what the release page links back to. */
  const listHref = $derived(
    listPath === null ? null : buildListHref(listPath, currentView, ctx.currentStack),
  );

  /**
   * Point the address bar at `href`.
   *
   * These are real navigations rather than shallow routing (`pushState`/
   * `replaceState`): a shallow entry comes back from a release page carrying the
   * *old* URL and payload, which is exactly how back used to land on the home
   * list. Neither list load reads the query string, so SvelteKit skips re-running
   * it when only the browsing state changes — a filter or keystroke costs no
   * server round trip.
   */
  function navigateTo(href: string, options: { replace: boolean }): void {
    syncedHref = href;
    void goto(href, { replaceState: options.replace, noScroll: true, keepFocus: true });
  }

  /** Move to another stack scope — a real move between views, so back can undo it. */
  function navigateToScope(): void {
    if (listHref === null) return;
    navigateTo(listHref, { replace: false });
  }

  function selectStack(stackId: number): void {
    // Send first: the machine's post-event context is the view we navigate to.
    app.send({ type: "STACK_SELECTED", stackId });
    navigateToScope();
  }

  function selectAllStacks(): void {
    app.send({ type: "STACK_SELECTED_ALL" });
    navigateToScope();
  }

  // Machine → URL: keep the address bar describing the current view. Filter,
  // search and sort changes replace the history entry so back doesn't have to
  // step through every keystroke. A search writes the address bar from its own
  // settle, once its results are in; everything else replaces it right away.
  $effect(() => {
    const href = listHref;
    if (href === null || href === syncedHref) return;
    if (ctx.searchQuery !== settledSearch) return;
    navigateTo(href, { replace: true });
  });

  // URL → machine: the address bar moved without us (browser back/forward, or a
  // link into another list view), so adopt whatever view it now describes.
  $effect(() => {
    const href = page.url.pathname + page.url.search;
    if (href === syncedHref) return;
    syncedHref = href;

    const stackId = stackIdFromListPath(page.url.pathname);
    const view = parseListViewState(page.url.searchParams, stackId);
    app.send({
      type: "VIEW_RESTORED",
      stackId,
      filter: view.filter,
      searchQuery: view.search,
      sort: view.sort,
      sortDirection: view.sortDirection,
    });
  });

  function buildBreadcrumbTrail(
    stackId: number,
    stacks: StackWithCount[],
  ): Array<{ id: number; name: string }> {
    const trail: Array<{ id: number; name: string }> = [];
    let current = stackId;
    const visited = new Set<number>();

    while (true) {
      const stack = stacks.find((s) => s.id === current);
      if (!stack || visited.has(current)) break;
      visited.add(current);
      trail.unshift({ id: stack.id, name: stack.name });
      if (stack.parent_stack_ids.length === 0) break;
      current = stack.parent_stack_ids[0];
    }

    return trail;
  }

  // ── Item actions ───────────────────────────────────────────────────────────
  async function onStatusChanged(itemId: number, status: ListenStatus): Promise<void> {
    const result = await api.updateListenStatus(itemId, status);
    app.send({ type: "LIST_REFRESH" });

    if (status === "listened" && result?.suggestions.length) {
      suggestions = result.suggestions;
      suggestionSourceId = itemId;
    }
  }

  async function onDelete(itemId: number): Promise<void> {
    items = items.filter((item) => item.id !== itemId);
    await api.deleteMusicItem(itemId);
  }

  async function onReorder(entries: string[]): Promise<void> {
    const contextKey = buildContextKey(ctx.currentFilter, ctx.currentStack);
    try {
      await api.saveOrderEntries(contextKey, entries);
    } catch (error) {
      console.error("Failed to persist reordered items:", error);
      app.send({ type: "LIST_REFRESH" });
      alert("Failed to save the new order. Please try again.");
    }
  }

  async function deleteStackById(stackId: number): Promise<void> {
    const stack = ctx.stacks.find((candidate) => candidate.id === stackId);
    const stackName = stack?.name ?? "this stack";
    if (!confirm(`Delete "${stackName}"? Links won't be deleted, just untagged.`)) {
      return;
    }

    await api.deleteStack(stackId);
    app.send({ type: "STACK_DELETED", stackId });
  }

  /**
   * Slot-machine sweep across the visible cards before Pick One settles on the
   * winner. Skipped for reduced motion, tiny lists, or when the picked item
   * isn't rendered in the current view.
   */
  async function rouletteToCard(targetId: number): Promise<void> {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return;
    }

    const cards = [...document.querySelectorAll<HTMLElement>(".music-card")];
    const target = document.querySelector<HTMLElement>(`.music-card[data-item-id="${targetId}"]`);
    if (cards.length < 2 || !target) {
      return;
    }

    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const clear = () => {
      for (const card of cards) card.classList.remove("music-card--roulette");
    };

    const steps = Math.min(8, cards.length + 3);
    for (let i = 0; i < steps; i++) {
      clear();
      const card = cards[Math.floor(Math.random() * cards.length)];
      card.classList.add("music-card--roulette");
      card.scrollIntoView({ block: "nearest" });
      await wait(55 + i * 16);
    }

    clear();
    target.classList.add("music-card--roulette");
    target.scrollIntoView({ block: "nearest" });
    await wait(320);
    target.classList.remove("music-card--roulette");
  }

  async function pickRandom(rating: number | null = null): Promise<{ id: number } | null> {
    const filters = buildMusicItemFilters("to-listen", ctx.currentStack);
    const result = await api.listMusicItems(filters);
    const pool =
      rating === null
        ? result.items
        : result.items.filter(
            (item) => storedToStarRating(item.rating, data.rating.starCount) === rating,
          );
    if (pool.length === 0) {
      return null;
    }
    const picked = pool[Math.floor(Math.random() * pool.length)];
    await rouletteToCard(picked.id);
    await goto(buildReleaseHref(picked.id, listHref));
    return picked;
  }
</script>

<svelte:head>
  <title>On The Beach</title>
  {#each PRIMARY_FEEDS as feed (feed.key)}
    <link
      rel="alternate"
      type="application/rss+xml"
      title={buildPrimaryFeedTitle(feed.key)}
      href={buildPrimaryFeedHref(feed.key)}
    />
  {/each}
  {#each ctx.stacks as stack (stack.id)}
    <link
      rel="alternate"
      type="application/rss+xml"
      title={buildStackFeedTitle(stack.name)}
      href={buildStackFeedHref(stack.id)}
      data-rss-feed-link={stack.id}
      data-rss-active-feed={ctx.currentStack === stack.id ? "true" : undefined}
    />
  {/each}
</svelte:head>

<main id="main" class="main">
  <AddForm
    bind:this={addFormComponent}
    {form}
    stacks={ctx.stacks}
    appReady={ctx.isReady}
    onStackCreated={refreshStacks}
    onItemCreated={() => app.send({ type: "ITEM_CREATED" })}
    onSearch={(query) => app.send({ type: "SEARCH_UPDATED", query })}
  />

  <section class="stack-section">
    <StackBar
      stacks={ctx.stacks}
      currentStack={ctx.currentStack}
      searchQuery={ctx.searchQuery}
      manageOpen={ctx.stackManageOpen}
      onSelectAll={selectAllStacks}
      onSelectStack={selectStack}
      onDeleteStack={deleteStackById}
      onToggleManage={() => app.send({ type: "STACK_MANAGE_TOGGLED" })}
    />
    <StackManagePanel
      open={ctx.stackManageOpen}
      stacks={ctx.stacks}
      searchQuery={ctx.searchQuery}
      onStacksChanged={refreshStacks}
      onDeleteStack={deleteStackById}
    />
  </section>

  <BrowseControls
    {app}
    ratingEnabled={data.rating.enabled}
    starCount={data.rating.starCount}
    onPickRandom={pickRandom}
  />

  {#if listRefreshFailed}
    <div class="list-notice" role="status">
      <span>
        {#if itemsCapped}
          Showing the first {items.length} releases — couldn't load the rest.
        {:else}
          Couldn't refresh the list.
        {/if}
      </span>
      <button type="button" class="btn list-notice__retry" onclick={() => void refreshList()}>
        Retry
      </button>
    </div>
  {/if}

  <MusicList
    {items}
    {childStacks}
    {breadcrumbs}
    rating={data.rating}
    stacks={ctx.stacks}
    currentStack={ctx.currentStack}
    currentFilter={ctx.currentFilter}
    searchQuery={ctx.searchQuery}
    backHref={listHref}
    {orderLocked}
    onSelectStack={selectStack}
    onRefreshList={() => app.send({ type: "LIST_REFRESH" })}
    onStacksChanged={refreshStacks}
    {onStatusChanged}
    {onDelete}
    {onReorder}
  />
</main>

<LinkPickerModal
  {form}
  onEnterManually={(candidate) => {
    if (candidate) addFormComponent?.populateFromCandidate(candidate);
  }}
/>

<DuplicateWarningModal {form} />

<SuggestionPickerModal
  {suggestions}
  sourceItemId={suggestionSourceId}
  onAccepted={() => app.send({ type: "LIST_REFRESH" })}
  onClosed={() => {
    suggestions = [];
    suggestionSourceId = null;
  }}
/>

<AddLoadingOverlay {form} />
