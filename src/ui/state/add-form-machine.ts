import { assign, fromCallback, fromPromise, sendTo, setup } from "xstate";

export const RECORD_DURATION_MS = 15000;
import type { DuplicateItemPayload, LinkReleaseCandidate } from "../../../domain/types";
import type { AddFormValues } from "../logic/add-form";
import { buildCreateMusicItemInputFromValues } from "../logic/add-form";
import {
  AmbiguousLinkApiError,
  DuplicateItemApiError,
  type ApiClient,
} from "../../services/api-client";

type ScanResultData = {
  artist?: string;
  title?: string;
  artworkUrl?: string;
  year?: string;
  label?: string;
  country?: string;
  catalogueNumber?: string;
};

type AddFormValuesInput = AddFormValues;

/**
 * The candidate ids "Select all" may act on — every row that isn't premarked
 * "in your list". Premarked rows stay user-selectable, but select-all never
 * touches them; the server skips any that end up selected anyway.
 */
export function selectableCandidateIds(candidates: LinkReleaseCandidate[]): string[] {
  return candidates.filter((candidate) => !candidate.inLibrary).map((c) => c.candidateId);
}

export interface AddFormContext {
  api: ApiClient;
  initialized: boolean;
  selectedStackIds: number[];
  scanState: "idle" | "scanning";
  recognizeState: "idle" | "recording" | "recognizing";
  submitState: "idle" | "submitting" | "error";
  showSecondaryFields: boolean;
  pendingValues: AddFormValuesInput[] | null;
  createdItemId: number | null;
  linkPicker: {
    url: string;
    message: string;
    candidates: LinkReleaseCandidate[];
    selectedCandidateIds: string[];
    pendingValues: AddFormValuesInput;
  } | null;
  duplicateWarning: DuplicateItemPayload | null;
  /**
   * Set only by "Add anyway" — the resubmit carries `forceDuplicate` so the
   * server skips the check that just warned. Every fresh submit clears it.
   */
  forceDuplicate: boolean;
  pendingScanBase64: string | null;
  pendingAudioBase64: string | null;
  pendingAudioMimeType: string | null;
  scanResult: ScanResultData | null;
  scanError: string | null;
  recognizeError: string | null;
  /** The server's reason the last submit failed — shown once, then consumed. */
  submitError: string | null;
}

export type AddFormEvent =
  | { type: "INITIALIZED" }
  | { type: "STACK_TOGGLED"; stackId: number; checked: boolean }
  | { type: "STACK_ADDED"; stackId: number }
  | { type: "STACK_REMOVED"; stackId: number }
  | { type: "CLEAR_STACKS" }
  | { type: "SUBMIT_CLICKED"; url: string; pendingValues?: AddFormValuesInput }
  | {
      type: "LINK_PICKER_OPENED";
      url: string;
      message: string;
      candidates: LinkReleaseCandidate[];
      pendingValues: AddFormValuesInput;
    }
  | { type: "CANDIDATE_TOGGLED"; candidateId: string }
  | { type: "ALL_CANDIDATES_SELECTED" }
  | { type: "CANDIDATE_SUBMITTED" }
  | { type: "LINK_PICKER_CANCELLED" }
  | { type: "ADD_ANYWAY_CLICKED" }
  | { type: "DUPLICATE_CANCELLED" }
  | { type: "ENTER_MANUALLY" }
  | { type: "CLEAR_CREATED_ITEM" }
  | { type: "FORM_RESET" }
  | { type: "SCAN_FILE_SELECTED"; imageBase64: string }
  | { type: "SCAN_RESULT_CONSUMED" }
  | { type: "RECOGNIZE_CLICKED" }
  | { type: "STOP_RECORDING" }
  | { type: "AUDIO_CAPTURED"; audioBase64: string; mimeType: string }
  | { type: "MIC_DENIED" }
  | { type: "RECOGNIZE_ERROR_CONSUMED" }
  | { type: "SUBMIT_ERROR_CONSUMED" };

export const addFormMachine = setup({
  types: {} as {
    context: AddFormContext;
    events: AddFormEvent;
    input: { api: ApiClient };
  },
  actors: {
    recordAudio: fromCallback(
      ({
        input,
        sendBack,
        receive,
      }: {
        input: { durationMs: number };
        sendBack: (
          event:
            | { type: "AUDIO_CAPTURED"; audioBase64: string; mimeType: string }
            | { type: "MIC_DENIED" },
        ) => void;
        receive: (listener: (event: { type: string }) => void) => void;
      }) => {
        let recorder: MediaRecorder | null = null;
        let stream: MediaStream | null = null;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        let stopRequested = false;

        void navigator.mediaDevices
          .getUserMedia({ audio: true })
          .then((s) => {
            if (stopRequested) {
              s.getTracks().forEach((t) => t.stop());
              return;
            }
            stream = s;

            const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
              ? "audio/webm;codecs=opus"
              : MediaRecorder.isTypeSupported("audio/webm")
                ? "audio/webm"
                : "audio/ogg";

            recorder = new MediaRecorder(stream, { mimeType });
            const chunks: Blob[] = [];

            recorder.ondataavailable = (e) => {
              if (e.data.size > 0) chunks.push(e.data);
            };

            recorder.onstop = () => {
              stream!.getTracks().forEach((t) => t.stop());
              if (timeoutId) clearTimeout(timeoutId);
              void new Blob(chunks, { type: mimeType }).arrayBuffer().then((buf) => {
                const uint8 = new Uint8Array(buf);
                let binary = "";
                for (let i = 0; i < uint8.length; i++) binary += String.fromCharCode(uint8[i]);
                sendBack({
                  type: "AUDIO_CAPTURED",
                  audioBase64: btoa(binary),
                  mimeType: mimeType.split(";")[0],
                });
              });
            };

            recorder.start();
            timeoutId = setTimeout(() => {
              if (recorder?.state === "recording") recorder.stop();
            }, input.durationMs);
          })
          .catch(() => sendBack({ type: "MIC_DENIED" }));

        receive((event) => {
          if (event.type === "STOP" && recorder?.state === "recording") recorder.stop();
        });

        return () => {
          stopRequested = true;
          if (timeoutId) clearTimeout(timeoutId);
          if (recorder?.state === "recording") recorder.stop();
          stream?.getTracks().forEach((t) => t.stop());
        };
      },
    ),
    recognizeMusic: fromPromise<
      { artist: string; title: string; album?: string; year?: string; artworkUrl?: string } | null,
      { api: ApiClient; audioBase64: string; mimeType: string }
    >(async ({ input }) => {
      const { api, audioBase64, mimeType } = input;
      const result = await api.recognizeMusic(audioBase64, mimeType);
      if (!result.recognized || !result.artist || !result.title) return null;

      // Look up artwork via MusicBrainz using the album title if available,
      // falling back to the track title. This is non-fatal.
      let artworkUrl: string | undefined;
      const lookupTitle = result.album ?? result.title;
      try {
        const lookup = await api.lookupRelease(
          result.artist,
          lookupTitle,
          result.year ?? undefined,
        );
        artworkUrl = lookup.artworkUrl;
      } catch {
        // non-fatal
      }

      return {
        artist: result.artist,
        title: result.title,
        album: result.album,
        year: result.year,
        artworkUrl,
      };
    }),
    scanCover: fromPromise<ScanResultData, { api: ApiClient; imageBase64: string }>(
      async ({ input }) => {
        const { api, imageBase64 } = input;
        const [uploadResult, scanResult] = await Promise.all([
          api.uploadReleaseImage(imageBase64),
          api.scanCover(imageBase64),
        ]);
        return {
          artworkUrl: uploadResult.artworkUrl,
          artist: scanResult.artist ?? undefined,
          title: scanResult.title ?? undefined,
          year: scanResult.year != null ? String(scanResult.year) : undefined,
          label: scanResult.label ?? undefined,
          country: scanResult.country ?? undefined,
          catalogueNumber: scanResult.catalogueNumber ?? undefined,
        };
      },
    ),
    submitItem: fromPromise<
      { itemId: number },
      {
        api: ApiClient;
        valuesArray: AddFormValuesInput[];
        selectedStackIds: number[];
        forceDuplicate: boolean;
      }
    >(async ({ input }) => {
      const { api, valuesArray, selectedStackIds } = input;

      const submitOne = async (values: AddFormValuesInput): Promise<number> => {
        // Enrich with MusicBrainz (non-fatal)
        let enrichedValues = { ...values };
        let musicbrainzReleaseId: string | undefined;
        let musicbrainzArtistId: string | undefined;

        if (values.artist.trim() && values.title.trim()) {
          try {
            const enrichment = await api.lookupRelease(
              values.artist.trim(),
              values.title.trim(),
              values.year.trim() || undefined,
            );
            if (enrichment.year != null && !values.year.trim())
              enrichedValues.year = String(enrichment.year);
            if (enrichment.label && !values.label.trim()) enrichedValues.label = enrichment.label;
            if (enrichment.country && !values.country.trim())
              enrichedValues.country = enrichment.country;
            if (enrichment.catalogueNumber && !values.catalogueNumber.trim())
              enrichedValues.catalogueNumber = enrichment.catalogueNumber;
            if (enrichment.artworkUrl && !values.artworkUrl.trim())
              enrichedValues.artworkUrl = enrichment.artworkUrl;
            if (enrichment.musicbrainzReleaseId)
              musicbrainzReleaseId = enrichment.musicbrainzReleaseId;
            if (enrichment.musicbrainzArtistId)
              musicbrainzArtistId = enrichment.musicbrainzArtistId;
          } catch {
            // non-fatal
          }
        }

        const item = await api.createMusicItem({
          ...buildCreateMusicItemInputFromValues(enrichedValues),
          listenStatus: "to-listen",
          musicbrainzReleaseId,
          musicbrainzArtistId,
          // The web form always wants to be warned; `forceDuplicate` is only
          // true on the "Add anyway" resubmit.
          warnOnDuplicate: true,
          forceDuplicate: input.forceDuplicate,
        });

        if (selectedStackIds.length > 0) {
          await api.setItemStacks(item.id, selectedStackIds);
        }

        return item.id;
      };

      const itemIds = await Promise.all(valuesArray.map(submitOne));
      return { itemId: itemIds[itemIds.length - 1] };
    }),
  },
}).createMachine({
  context: ({ input }) => ({
    api: input.api,
    initialized: false,
    selectedStackIds: [],
    scanState: "idle",
    recognizeState: "idle",
    submitState: "idle",
    showSecondaryFields: false,
    pendingValues: null,
    createdItemId: null,
    linkPicker: null,
    duplicateWarning: null,
    forceDuplicate: false,
    pendingScanBase64: null,
    pendingAudioBase64: null,
    pendingAudioMimeType: null,
    scanResult: null,
    scanError: null,
    recognizeError: null,
    submitError: null,
  }),
  initial: "idle",
  on: {
    INITIALIZED: {
      actions: assign({ initialized: true }),
    },
    STACK_TOGGLED: {
      actions: assign(({ context, event }) => {
        const exists = context.selectedStackIds.includes(event.stackId);
        if (event.checked && !exists) {
          return { selectedStackIds: [...context.selectedStackIds, event.stackId] };
        }
        if (!event.checked && exists) {
          return {
            selectedStackIds: context.selectedStackIds.filter((id) => id !== event.stackId),
          };
        }
        return {};
      }),
    },
    STACK_ADDED: {
      actions: assign(({ context, event }) => {
        if (context.selectedStackIds.includes(event.stackId)) return {};
        return { selectedStackIds: [...context.selectedStackIds, event.stackId] };
      }),
    },
    STACK_REMOVED: {
      actions: assign(({ context, event }) => ({
        selectedStackIds: context.selectedStackIds.filter((id) => id !== event.stackId),
      })),
    },
    CLEAR_STACKS: {
      actions: assign({ selectedStackIds: [] }),
    },

    CLEAR_CREATED_ITEM: {
      actions: assign({ createdItemId: null }),
    },
    FORM_RESET: {
      target: ".idle",
      actions: assign({
        showSecondaryFields: false,
        linkPicker: null,
        duplicateWarning: null,
        forceDuplicate: false,
        submitState: "idle" as const,
        pendingValues: null,
        createdItemId: null,
        pendingScanBase64: null,
        pendingAudioBase64: null,
        pendingAudioMimeType: null,
        scanResult: null,
        scanError: null,
        recognizeState: "idle" as const,
        recognizeError: null,
        submitError: null,
      }),
    },
    SCAN_FILE_SELECTED: {
      guard: ({ context }) => context.submitState !== "submitting",
      target: ".scanning",
      actions: assign(({ event }) => ({
        pendingScanBase64: event.imageBase64,
        scanState: "scanning" as const,
      })),
    },
    SCAN_RESULT_CONSUMED: {
      actions: assign({ scanResult: null, scanError: null }),
    },
    RECOGNIZE_ERROR_CONSUMED: {
      actions: assign({ recognizeError: null }),
    },
    SUBMIT_ERROR_CONSUMED: {
      actions: assign({ submitError: null }),
    },
  },
  states: {
    idle: {
      on: {
        RECOGNIZE_CLICKED: {
          guard: ({ context }) => context.submitState !== "submitting",
          target: "recording",
        },
        SUBMIT_CLICKED: [
          {
            guard: ({ event }) => !event.url.trim(),
            target: "enteringManually",
            actions: assign({ showSecondaryFields: true }),
          },
          {
            // url is present — go to submitting
            target: "submitting",
            actions: assign(({ event }) => ({
              pendingValues: event.pendingValues ? [event.pendingValues] : null,
              submitState: "submitting" as const,
              forceDuplicate: false,
              submitError: null,
            })),
          },
        ],
        LINK_PICKER_OPENED: {
          target: "linkPickerOpen",
          actions: assign(({ event }) => ({
            linkPicker: {
              url: event.url,
              message: event.message,
              candidates: event.candidates,
              selectedCandidateIds: [],
              pendingValues: event.pendingValues,
            },
          })),
        },
      },
    },
    enteringManually: {
      on: {
        SUBMIT_CLICKED: {
          guard: ({ event }) =>
            event.pendingValues != null &&
            !!(
              event.url?.trim() ||
              event.pendingValues.title?.trim() ||
              event.pendingValues.artist?.trim()
            ),
          target: "submitting",
          actions: assign(({ event }) => ({
            pendingValues: event.pendingValues ? [event.pendingValues] : null,
            submitState: "submitting" as const,
            forceDuplicate: false,
            submitError: null,
          })),
        },
        LINK_PICKER_OPENED: {
          target: "linkPickerOpen",
          actions: assign(({ event }) => ({
            linkPicker: {
              url: event.url,
              message: event.message,
              candidates: event.candidates,
              selectedCandidateIds: [],
              pendingValues: event.pendingValues,
            },
          })),
        },
      },
    },
    linkPickerOpen: {
      on: {
        CANDIDATE_TOGGLED: {
          actions: assign(({ context, event }) => {
            if (!context.linkPicker) return {};
            const ids = context.linkPicker.selectedCandidateIds;
            const isSelected = ids.includes(event.candidateId);
            return {
              linkPicker: {
                ...context.linkPicker,
                selectedCandidateIds: isSelected
                  ? ids.filter((id) => id !== event.candidateId)
                  : [...ids, event.candidateId],
              },
            };
          }),
        },
        ALL_CANDIDATES_SELECTED: {
          actions: assign(({ context }) => {
            const picker = context.linkPicker;
            if (!picker) return {};
            const selectableIds = selectableCandidateIds(picker.candidates);
            const selected = picker.selectedCandidateIds;
            // "Select all" picks every row that isn't already in the library,
            // leaving any premarked row the user ticked by hand alone. Once
            // every selectable row is in, the same button reads "Select none"
            // and clears the whole selection.
            const allSelectableSelected =
              selectableIds.length > 0 && selectableIds.every((id) => selected.includes(id));
            return {
              linkPicker: {
                ...picker,
                selectedCandidateIds: allSelectableSelected
                  ? []
                  : [...new Set([...selected, ...selectableIds])],
              },
            };
          }),
        },
        CANDIDATE_SUBMITTED: {
          guard: ({ context }) => (context.linkPicker?.selectedCandidateIds.length ?? 0) > 0,
          target: "submitting",
          actions: assign(({ context }) => {
            const { selectedCandidateIds, candidates, pendingValues: base } = context.linkPicker!;
            const selectedCandidates = selectedCandidateIds
              .map((id) => candidates.find((c) => c.candidateId === id))
              .filter((c): c is LinkReleaseCandidate => c != null);
            return {
              pendingValues:
                selectedCandidates.length > 0
                  ? selectedCandidates.map((candidate) => ({
                      ...base,
                      artist: candidate.artist ?? base.artist,
                      title: candidate.title || base.title,
                      itemType: candidate.itemType ?? base.itemType,
                    }))
                  : [base],
              submitState: "submitting" as const,
              forceDuplicate: false,
              linkPicker: null,
              submitError: null,
            };
          }),
        },
        LINK_PICKER_CANCELLED: {
          target: "idle",
          actions: assign({ linkPicker: null }),
        },
        ENTER_MANUALLY: {
          target: "enteringManually",
          actions: assign({ showSecondaryFields: true, linkPicker: null }),
        },
      },
    },
    duplicateOpen: {
      on: {
        ADD_ANYWAY_CLICKED: {
          target: "submitting",
          actions: assign({
            submitState: "submitting" as const,
            forceDuplicate: true,
            duplicateWarning: null,
            submitError: null,
          }),
        },
        DUPLICATE_CANCELLED: {
          target: "idle",
          actions: assign({
            submitState: "idle" as const,
            duplicateWarning: null,
          }),
        },
      },
    },
    scanning: {
      invoke: {
        src: "scanCover",
        input: ({ context }) => ({
          api: context.api,
          imageBase64: context.pendingScanBase64!,
        }),
        onDone: [
          {
            guard: ({ context }) => context.showSecondaryFields,
            target: "enteringManually",
            actions: assign(({ event }) => ({
              scanState: "idle" as const,
              scanResult: event.output,
              pendingScanBase64: null,
              scanError: null,
            })),
          },
          {
            target: "enteringManually",
            actions: assign(({ event }) => ({
              scanState: "idle" as const,
              scanResult: event.output,
              pendingScanBase64: null,
              scanError: null,
              showSecondaryFields: true,
            })),
          },
        ],
        onError: [
          {
            guard: ({ context }) => context.showSecondaryFields,
            target: "enteringManually",
            actions: assign(({ event }) => ({
              scanState: "idle" as const,
              scanError: String(event.error),
              pendingScanBase64: null,
              scanResult: null,
            })),
          },
          {
            target: "idle",
            actions: assign(({ event }) => ({
              scanState: "idle" as const,
              scanError: String(event.error),
              pendingScanBase64: null,
              scanResult: null,
            })),
          },
        ],
      },
    },
    submitting: {
      invoke: {
        src: "submitItem",
        input: ({ context }) => ({
          api: context.api,
          valuesArray: context.pendingValues!,
          selectedStackIds: context.selectedStackIds,
          forceDuplicate: context.forceDuplicate,
        }),
        onDone: {
          target: "idle",
          actions: assign(({ event }) => ({
            submitState: "idle" as const,
            createdItemId: event.output.itemId,
            pendingValues: null,
            showSecondaryFields: false,
            selectedStackIds: [],
            forceDuplicate: false,
          })),
        },
        onError: [
          {
            guard: ({ event }) => event.error instanceof DuplicateItemApiError,
            target: "duplicateOpen",
            actions: assign(({ event }) => ({
              submitState: "idle" as const,
              duplicateWarning: (event.error as DuplicateItemApiError).payload,
            })),
          },
          {
            guard: ({ event }) => event.error instanceof AmbiguousLinkApiError,
            target: "linkPickerOpen",
            actions: assign(({ event, context }) => ({
              submitState: "idle" as const,
              linkPicker: {
                url: (event.error as AmbiguousLinkApiError).payload.url,
                message: (event.error as AmbiguousLinkApiError).payload.message,
                candidates: (event.error as AmbiguousLinkApiError).payload.candidates,
                selectedCandidateIds: [],
                pendingValues: context.pendingValues![0],
              },
            })),
          },
          {
            target: "idle",
            actions: assign(({ event }) => ({
              submitState: "error" as const,
              submitError: event.error instanceof Error ? event.error.message : String(event.error),
            })),
          },
        ],
      },
    },
    recording: {
      entry: assign({ recognizeState: "recording" as const, recognizeError: null }),
      invoke: {
        id: "recordAudio",
        src: "recordAudio",
        input: { durationMs: RECORD_DURATION_MS },
      },
      on: {
        AUDIO_CAPTURED: {
          target: "recognizing",
          actions: assign(({ event }) => ({
            recognizeState: "recognizing" as const,
            pendingAudioBase64: event.audioBase64,
            pendingAudioMimeType: event.mimeType,
          })),
        },
        MIC_DENIED: {
          target: "idle",
          actions: assign({
            recognizeState: "idle" as const,
            recognizeError: "Microphone access is required for music recognition.",
          }),
        },
        STOP_RECORDING: {
          actions: sendTo("recordAudio", { type: "STOP" }),
        },
      },
    },
    recognizing: {
      invoke: {
        src: "recognizeMusic",
        input: ({ context }) => ({
          api: context.api,
          audioBase64: context.pendingAudioBase64!,
          mimeType: context.pendingAudioMimeType!,
        }),
        onDone: [
          {
            // Nothing recognized
            guard: ({ event }) => event.output === null,
            target: "idle",
            actions: assign({
              recognizeState: "idle" as const,
              pendingAudioBase64: null,
              pendingAudioMimeType: null,
              recognizeError: "Song not recognised. Try again in a quieter environment.",
            }),
          },
          {
            // Recognized — auto-submit
            target: "submitting",
            actions: assign(({ event }) => {
              const result = event.output!;
              return {
                recognizeState: "idle" as const,
                pendingAudioBase64: null,
                pendingAudioMimeType: null,
                submitState: "submitting" as const,
                forceDuplicate: false,
                submitError: null,
                pendingValues: [
                  {
                    url: "",
                    artist: result.artist,
                    title: result.title,
                    itemType: "track" as const,
                    label: "",
                    year: result.year ?? "",
                    country: "",
                    genre: "",
                    catalogueNumber: "",
                    notes: result.album ? `Album: ${result.album}` : "",
                    artworkUrl: result.artworkUrl ?? "",
                  },
                ],
              };
            }),
          },
        ],
        onError: {
          target: "idle",
          actions: assign(({ event }) => ({
            recognizeState: "idle" as const,
            pendingAudioBase64: null,
            pendingAudioMimeType: null,
            recognizeError: `Recognition failed: ${String(event.error)}`,
          })),
        },
      },
    },
  },
});
