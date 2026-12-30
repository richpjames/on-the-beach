import { createActor, fromCallback, waitFor } from "xstate";
import { describe, expect, it } from "bun:test";

import type { LinkReleaseCandidate } from "../../src/domain/types";
import { addFormMachine, type AddFormEvent } from "../../src/ui/state/add-form-machine";
import { appMachine } from "../../src/ui/state/app-machine";
import { playerMachine } from "../../src/ui/state/player-machine";
import {
  initialRatingState,
  resolveRatingClick,
  transitionRatingState,
} from "../../src/ui/state/rating-machine";

function makeMockApi(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    createMusicItem: async () => ({
      id: 42,
      title: "Test",
      artist: "Artist",
      itemType: "album",
      listenStatus: "to-listen",
      createdAt: "",
      updatedAt: "",
    }),
    lookupRelease: async () => ({}),
    setItemStacks: async () => {},
    listStacks: async () => [],
    ...overrides,
  };
}

describe("app state machine", () => {
  it("tracks filter and stack selection", () => {
    const actor = createActor(appMachine, { input: {} }).start();

    actor.send({ type: "APP_READY" });
    actor.send({ type: "FILTER_SELECTED", filter: "listened" });
    actor.send({ type: "STACK_SELECTED", stackId: 4 });
    actor.send({ type: "SEARCH_UPDATED", query: "dub" });
    actor.send({ type: "SORT_UPDATED", sort: "star-rating" });

    const ctx = actor.getSnapshot().context;
    expect(ctx.isReady).toBe(true);
    expect(ctx.currentFilter).toBe("all");
    expect(ctx.currentStack).toBe(4);
    expect(ctx.searchQuery).toBe("dub");
    expect(ctx.currentSort).toBe("star-rating");

    actor.send({ type: "STACK_SELECTED_ALL" });
    expect(actor.getSnapshot().context.currentStack).toBeNull();
  });

  it("seeds the whole browsing view from input", () => {
    const actor = createActor(appMachine, {
      input: {
        currentStack: 4,
        currentFilter: "listened",
        searchQuery: "dub",
        currentSort: "star-rating",
        currentSortDirection: "asc",
        needsListRefresh: true,
      },
    }).start();

    const ctx = actor.getSnapshot().context;
    expect(ctx.currentStack).toBe(4);
    expect(ctx.currentFilter).toBe("listened");
    expect(ctx.searchQuery).toBe("dub");
    expect(ctx.currentSort).toBe("star-rating");
    expect(ctx.currentSortDirection).toBe("asc");
    // Non-zero so the mounted list refetches past the server-rendered default.
    expect(ctx.listVersion).toBe(1);
  });

  it("starts at listVersion 0 when the seeded view is the default one", () => {
    const actor = createActor(appMachine, { input: { currentStack: 4 } }).start();

    expect(actor.getSnapshot().context.listVersion).toBe(0);
  });

  it("refreshes list and stacks when APP_READY arrives after hydration", () => {
    const actor = createActor(appMachine, { input: {} }).start();

    actor.send({ type: "APP_READY" });

    const after = actor.getSnapshot().context;
    expect(after.isReady).toBe(true);
    expect(after.listVersion).toBe(1);
    expect(after.stackBarVersion).toBe(1);
  });

  it("does not bump an already-pending refresh when APP_READY arrives", () => {
    const actor = createActor(appMachine, {
      input: { needsListRefresh: true },
    }).start();

    actor.send({ type: "APP_READY" });

    const after = actor.getSnapshot().context;
    expect(after.listVersion).toBe(1);
    expect(after.stackBarVersion).toBe(1);
  });

  it("adopts the whole view on VIEW_RESTORED", () => {
    const actor = createActor(appMachine, { input: {} }).start();

    actor.send({ type: "STACK_SELECTED", stackId: 4 });
    actor.send({ type: "SEARCH_UPDATED", query: "dub" });
    const before = actor.getSnapshot().context.listVersion;

    actor.send({
      type: "VIEW_RESTORED",
      stackId: null,
      filter: "listened",
      searchQuery: "",
      sort: "date-listened",
      sortDirection: "asc",
    });

    const ctx = actor.getSnapshot().context;
    expect(ctx.currentStack).toBeNull();
    expect(ctx.currentFilter).toBe("listened");
    expect(ctx.searchQuery).toBe("");
    expect(ctx.currentSort).toBe("date-listened");
    expect(ctx.currentSortDirection).toBe("asc");
    expect(ctx.listVersion).toBe(before + 1);
  });

  it("resets active stack when deleted", () => {
    const actor = createActor(appMachine, { input: {} }).start();

    actor.send({ type: "STACK_SELECTED", stackId: 2 });
    actor.send({
      type: "STACKS_LOADED",
      stacks: [
        { id: 2, name: "Dub", created_at: "", parent_stack_id: null, item_count: 1 },
        { id: 3, name: "House", created_at: "", parent_stack_id: null, item_count: 1 },
      ],
    });

    actor.send({ type: "STACK_DELETED", stackId: 2 });
    const ctx = actor.getSnapshot().context;
    expect(ctx.currentStack).toBeNull();
    expect(ctx.stacks.map((stack) => stack.id)).toEqual([3]);
  });

  it("accepts REMINDERS_READY event without error", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    // Should not throw — event is a no-op for now
    actor.send({ type: "REMINDERS_READY", itemIds: [1, 2] });
    expect(actor.getSnapshot().context.isReady).toBe(false); // unchanged
  });
});

describe("add form state machine", () => {
  it("adds, toggles, and clears selected stacks", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();

    actor.send({ type: "INITIALIZED" });
    actor.send({ type: "STACK_ADDED", stackId: 5 });
    actor.send({ type: "STACK_ADDED", stackId: 5 }); // duplicate — should be ignored
    actor.send({ type: "STACK_TOGGLED", stackId: 7, checked: true });
    actor.send({ type: "STACK_REMOVED", stackId: 5 });

    const ctx = actor.getSnapshot().context;
    expect(ctx.initialized).toBe(true);
    expect(ctx.selectedStackIds).toEqual([7]);

    actor.send({ type: "CLEAR_STACKS" });
    expect(actor.getSnapshot().context.selectedStackIds).toEqual([]);
  });
});

describe("add form machine — secondary fields and link picker", () => {
  it("reveals secondary fields when SUBMIT_CLICKED with no url", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    actor.send({ type: "SUBMIT_CLICKED", url: "" });
    expect(actor.getSnapshot().context.showSecondaryFields).toBe(true);
    expect(actor.getSnapshot().value).toBe("enteringManually");
  });

  it("transitions to submitting when SUBMIT_CLICKED with a url", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com/release" });
    expect(actor.getSnapshot().context.showSecondaryFields).toBe(false);
    // Now transitions to submitting (Task 2 implemented)
    expect(actor.getSnapshot().value).toBe("submitting");
  });

  it("opens link picker with candidates", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    const pendingValues = {
      url: "https://example.com",
      title: "",
      artist: "",
      itemType: "album",
      label: "",
      year: "",
      country: "",
      genre: "",
      catalogueNumber: "",
      notes: "",
      artworkUrl: "",
    };
    actor.send({
      type: "LINK_PICKER_OPENED",
      url: "https://example.com",
      message: "Pick one",
      candidates: [{ candidateId: "a", title: "Release A", artist: "Artist", itemType: "album" }],
      pendingValues,
    });
    const ctx = actor.getSnapshot().context;
    expect(actor.getSnapshot().value).toBe("linkPickerOpen");
    expect(ctx.linkPicker?.candidates).toHaveLength(1);
    expect(ctx.linkPicker?.selectedCandidateIds).toEqual([]);
  });

  it("selects a link picker candidate", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    const pendingValues = {
      url: "https://example.com",
      title: "",
      artist: "",
      itemType: "album",
      label: "",
      year: "",
      country: "",
      genre: "",
      catalogueNumber: "",
      notes: "",
      artworkUrl: "",
    };
    actor.send({
      type: "LINK_PICKER_OPENED",
      url: "https://example.com",
      message: "Pick one",
      candidates: [{ candidateId: "a", title: "Release A", artist: "Artist", itemType: "album" }],
      pendingValues,
    });
    actor.send({ type: "CANDIDATE_TOGGLED", candidateId: "a" });
    expect(actor.getSnapshot().context.linkPicker?.selectedCandidateIds).toEqual(["a"]);
  });

  // Shared plumbing for the roundup premark/select-all cases below.
  const basePendingValues = {
    url: "https://example.com",
    title: "",
    artist: "",
    itemType: "album",
    label: "",
    year: "",
    country: "",
    genre: "",
    catalogueNumber: "",
    notes: "",
    artworkUrl: "",
  };

  function openPicker(
    actor: { send: (event: AddFormEvent) => void },
    candidates: LinkReleaseCandidate[],
  ): void {
    actor.send({
      type: "LINK_PICKER_OPENED",
      url: "https://example.com",
      message: "Pick one",
      candidates,
      pendingValues: basePendingValues,
    });
  }

  it("select-all picks every non-premarked row but never a premarked one", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    openPicker(actor, [
      { candidateId: "a", title: "Already saved", artist: "Artist", inLibrary: true },
      { candidateId: "b", title: "New one", artist: "Artist" },
      { candidateId: "c", title: "Another new", artist: "Artist" },
    ]);
    actor.send({ type: "ALL_CANDIDATES_SELECTED" });
    expect(actor.getSnapshot().context.linkPicker?.selectedCandidateIds).toEqual(["b", "c"]);
  });

  it("select-all preserves a premarked row the user already ticked by hand", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    openPicker(actor, [
      { candidateId: "a", title: "Already saved", artist: "Artist", inLibrary: true },
      { candidateId: "b", title: "New one", artist: "Artist" },
    ]);
    actor.send({ type: "CANDIDATE_TOGGLED", candidateId: "a" });
    actor.send({ type: "ALL_CANDIDATES_SELECTED" });
    expect(actor.getSnapshot().context.linkPicker?.selectedCandidateIds).toEqual(["a", "b"]);
  });

  it("select-all flips to select-none and clears once every selectable row is in", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    openPicker(actor, [
      { candidateId: "a", title: "Already saved", artist: "Artist", inLibrary: true },
      { candidateId: "b", title: "New one", artist: "Artist" },
    ]);
    actor.send({ type: "ALL_CANDIDATES_SELECTED" });
    expect(actor.getSnapshot().context.linkPicker?.selectedCandidateIds).toEqual(["b"]);
    actor.send({ type: "ALL_CANDIDATES_SELECTED" });
    expect(actor.getSnapshot().context.linkPicker?.selectedCandidateIds).toEqual([]);
  });

  it("select-all is a no-op when every candidate is premarked", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    openPicker(actor, [
      { candidateId: "a", title: "Already saved", artist: "Artist", inLibrary: true },
      { candidateId: "b", title: "Also saved", artist: "Artist", inLibrary: true },
    ]);
    actor.send({ type: "ALL_CANDIDATES_SELECTED" });
    expect(actor.getSnapshot().context.linkPicker?.selectedCandidateIds).toEqual([]);
  });

  it("a lone premarked selection still enables submit", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    openPicker(actor, [
      { candidateId: "a", title: "Already saved", artist: "Artist", inLibrary: true },
    ]);
    actor.send({ type: "CANDIDATE_TOGGLED", candidateId: "a" });
    actor.send({ type: "CANDIDATE_SUBMITTED" });
    expect(actor.getSnapshot().value).toBe("submitting");
  });

  it("cancels link picker and returns to idle", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    const pendingValues = {
      url: "https://example.com",
      title: "",
      artist: "",
      itemType: "album",
      label: "",
      year: "",
      country: "",
      genre: "",
      catalogueNumber: "",
      notes: "",
      artworkUrl: "",
    };
    actor.send({
      type: "LINK_PICKER_OPENED",
      url: "https://example.com",
      message: "Pick one",
      candidates: [],
      pendingValues,
    });
    actor.send({ type: "LINK_PICKER_CANCELLED" });
    expect(actor.getSnapshot().value).toBe("idle");
    expect(actor.getSnapshot().context.linkPicker).toBeNull();
  });

  it("enter manually from link picker sets showSecondaryFields and goes to enteringManually", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    const pendingValues = {
      url: "https://example.com",
      title: "",
      artist: "",
      itemType: "album",
      label: "",
      year: "",
      country: "",
      genre: "",
      catalogueNumber: "",
      notes: "",
      artworkUrl: "",
    };
    actor.send({
      type: "LINK_PICKER_OPENED",
      url: "https://example.com",
      message: "Pick one",
      candidates: [],
      pendingValues,
    });
    actor.send({ type: "ENTER_MANUALLY" });
    expect(actor.getSnapshot().value).toBe("enteringManually");
    expect(actor.getSnapshot().context.showSecondaryFields).toBe(true);
    expect(actor.getSnapshot().context.linkPicker).toBeNull();
  });

  it("LINK_PICKER_CANCELLED from enteringManually path returns to idle (by design)", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    const pendingValues = {
      url: "https://example.com",
      title: "",
      artist: "",
      itemType: "album",
      label: "",
      year: "",
      country: "",
      genre: "",
      catalogueNumber: "",
      notes: "",
      artworkUrl: "",
    };
    // Enter manually first
    actor.send({ type: "SUBMIT_CLICKED", url: "" });
    expect(actor.getSnapshot().value).toBe("enteringManually");
    // Then open link picker
    actor.send({
      type: "LINK_PICKER_OPENED",
      url: "https://example.com",
      message: "Pick one",
      candidates: [],
      pendingValues,
    });
    expect(actor.getSnapshot().value).toBe("linkPickerOpen");
    // Cancel always goes to idle (by design)
    actor.send({ type: "LINK_PICKER_CANCELLED" });
    expect(actor.getSnapshot().value).toBe("idle");
  });

  it("FORM_RESET returns to idle and clears fields", () => {
    const actor = createActor(addFormMachine, { input: { api: makeMockApi() as any } }).start();
    actor.send({ type: "SUBMIT_CLICKED", url: "" });
    expect(actor.getSnapshot().value).toBe("enteringManually");
    actor.send({ type: "FORM_RESET" });
    expect(actor.getSnapshot().value).toBe("idle");
    expect(actor.getSnapshot().context.showSecondaryFields).toBe(false);
  });
});

describe("add form machine — async submit flow", () => {
  const pendingValues = {
    url: "https://example.com",
    title: "Test Album",
    artist: "Test Artist",
    itemType: "album",
    label: "",
    year: "",
    country: "",
    genre: "",
    catalogueNumber: "",
    notes: "",
    artworkUrl: "",
  };

  it("transitions through submitting to idle on success, sets createdItemId", async () => {
    const api = makeMockApi() as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });

    expect(actor.getSnapshot().value).toBe("submitting");

    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });

    expect(actor.getSnapshot().value).toBe("idle");
    expect(actor.getSnapshot().context.createdItemId).toBe(42);
    expect(actor.getSnapshot().context.submitState).toBe("idle");
    expect(actor.getSnapshot().context.showSecondaryFields).toBe(false);
    expect(actor.getSnapshot().context.selectedStackIds).toEqual([]);
  });

  it("transitions to linkPickerOpen on AmbiguousLinkApiError", async () => {
    const { AmbiguousLinkApiError } = await import("../../src/services/api-client");
    const api = makeMockApi({
      createMusicItem: async () => {
        throw new AmbiguousLinkApiError({
          url: "https://x.com",
          message: "Pick one",
          candidates: [
            { candidateId: "a", title: "Release A", artist: "Artist", itemType: "album" },
          ],
        });
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });

    expect(actor.getSnapshot().value).toBe("linkPickerOpen");
    expect(actor.getSnapshot().context.linkPicker?.message).toBe("Pick one");
    expect(actor.getSnapshot().context.linkPicker?.candidates).toHaveLength(1);
  });

  it("transitions to idle with error submitState on unexpected error", async () => {
    const api = makeMockApi({
      createMusicItem: async () => {
        throw new Error("Network error");
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });

    expect(actor.getSnapshot().value).toBe("idle");
    expect(actor.getSnapshot().context.submitState).toBe("error");
    expect(actor.getSnapshot().context.submitError).toBe("Network error");
  });

  it("keeps the server's own rejection message for the form to show", async () => {
    const api = makeMockApi({
      createMusicItem: async () => {
        throw new Error(
          "This server can't read unknown links: no extraction key (MISTRAL_API_KEY) is configured",
        );
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });

    expect(actor.getSnapshot().context.submitError).toBe(
      "This server can't read unknown links: no extraction key (MISTRAL_API_KEY) is configured",
    );

    actor.send({ type: "SUBMIT_ERROR_CONSUMED" });
    expect(actor.getSnapshot().context.submitError).toBeNull();
  });

  it("clears submitError when a new submit starts", async () => {
    let callCount = 0;
    const api = makeMockApi({
      createMusicItem: async () => {
        callCount++;
        if (callCount === 1) throw new Error("Network error");
        return {
          id: 42,
          title: "Test",
          artist: "Artist",
          itemType: "album",
          listenStatus: "to-listen",
          createdAt: "",
          updatedAt: "",
        };
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });
    expect(actor.getSnapshot().context.submitError).toBe("Network error");

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    expect(actor.getSnapshot().value).toBe("submitting");
    expect(actor.getSnapshot().context.submitError).toBeNull();

    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });
    expect(actor.getSnapshot().context.createdItemId).toBe(42);
    expect(actor.getSnapshot().context.submitError).toBeNull();
  });

  it("clears submitError on FORM_RESET", async () => {
    const api = makeMockApi({
      createMusicItem: async () => {
        throw new Error("Network error");
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });
    expect(actor.getSnapshot().context.submitError).toBe("Network error");

    actor.send({ type: "FORM_RESET" });
    expect(actor.getSnapshot().context.submitError).toBeNull();
    expect(actor.getSnapshot().context.submitState).toBe("idle");
  });

  it("submits from enteringManually state", async () => {
    const api = makeMockApi() as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "" });
    expect(actor.getSnapshot().value).toBe("enteringManually");

    actor.send({ type: "SUBMIT_CLICKED", url: "", pendingValues });
    expect(actor.getSnapshot().value).toBe("submitting");

    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });
    expect(actor.getSnapshot().value).toBe("idle");
    expect(actor.getSnapshot().context.createdItemId).toBe(42);
  });

  it("ignores SUBMIT_CLICKED from enteringManually when pendingValues is absent", () => {
    const api = makeMockApi() as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();
    actor.send({ type: "SUBMIT_CLICKED", url: "" }); // go to enteringManually
    expect(actor.getSnapshot().value).toBe("enteringManually");
    actor.send({ type: "SUBMIT_CLICKED", url: "" }); // no pendingValues — should be ignored
    expect(actor.getSnapshot().value).toBe("enteringManually"); // stays in enteringManually
  });

  it("submits selected candidate from link picker", async () => {
    const { AmbiguousLinkApiError } = await import("../../src/services/api-client");
    let callCount = 0;
    const api = makeMockApi({
      createMusicItem: async () => {
        callCount++;
        if (callCount === 1) {
          throw new AmbiguousLinkApiError({
            url: "https://x.com",
            message: "Pick one",
            candidates: [
              { candidateId: "a", title: "Release A", artist: "Artist", itemType: "album" },
            ],
          });
        }
        return {
          id: 99,
          title: "Release A",
          artist: "Artist",
          itemType: "album",
          listenStatus: "to-listen",
          createdAt: "",
          updatedAt: "",
        };
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });
    expect(actor.getSnapshot().value).toBe("linkPickerOpen");

    actor.send({ type: "CANDIDATE_TOGGLED", candidateId: "a" });
    actor.send({ type: "CANDIDATE_SUBMITTED" });
    expect(actor.getSnapshot().value).toBe("submitting");

    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });
    expect(actor.getSnapshot().value).toBe("idle");
    expect(actor.getSnapshot().context.createdItemId).toBe(99);
  });
});

describe("add form machine — duplicate warning flow", () => {
  const pendingValues = {
    url: "https://example.com",
    title: "Test Album",
    artist: "Test Artist",
    itemType: "album",
    label: "",
    year: "",
    country: "",
    genre: "",
    catalogueNumber: "",
    notes: "",
    artworkUrl: "",
  };

  function duplicatePayload() {
    return {
      kind: "duplicate_item" as const,
      message: "This looks like something already in your list.",
      items: [
        {
          id: 7,
          title: "Test Album",
          artist_name: "Test Artist",
          listen_status: "to-listen",
        },
      ],
    };
  }

  it("transitions to duplicateOpen on DuplicateItemApiError", async () => {
    const { DuplicateItemApiError } = await import("../../src/services/api-client");
    const api = makeMockApi({
      createMusicItem: async () => {
        throw new DuplicateItemApiError(duplicatePayload());
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    await waitFor(actor, (snapshot) => snapshot.value !== "submitting", { timeout: 5000 });

    expect(actor.getSnapshot().value).toBe("duplicateOpen");
    expect(actor.getSnapshot().context.submitState).toBe("idle");
    expect(actor.getSnapshot().context.duplicateWarning?.items).toHaveLength(1);
    expect(actor.getSnapshot().context.duplicateWarning?.items[0]?.title).toBe("Test Album");
  });

  it("add anyway resubmits with forceDuplicate, then a fresh submit is unforced", async () => {
    const { DuplicateItemApiError } = await import("../../src/services/api-client");
    const calls: Array<Record<string, unknown>> = [];
    let call = 0;
    const api = makeMockApi({
      createMusicItem: async (input: Record<string, unknown>) => {
        calls.push(input);
        call += 1;
        if (call === 1) {
          throw new DuplicateItemApiError(duplicatePayload());
        }
        return {
          id: 42 + call,
          title: "Test Album",
          artist: "Test Artist",
          itemType: "album",
          listenStatus: "to-listen",
          createdAt: "",
          updatedAt: "",
        };
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    await waitFor(actor, (snapshot) => snapshot.value === "duplicateOpen", { timeout: 5000 });

    actor.send({ type: "ADD_ANYWAY_CLICKED" });
    expect(actor.getSnapshot().value).toBe("submitting");
    await waitFor(actor, (snapshot) => snapshot.value === "idle", { timeout: 5000 });
    expect(actor.getSnapshot().context.createdItemId).toBeGreaterThan(0);

    // Every web submit asks for warnings; only the resubmit forces past one.
    expect(calls[0]!.warnOnDuplicate).toBe(true);
    expect(calls[0]!.forceDuplicate).toBe(false);
    expect(calls[1]!.warnOnDuplicate).toBe(true);
    expect(calls[1]!.forceDuplicate).toBe(true);

    // A later, separate add must start from scratch — not still forced.
    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com/other", pendingValues });
    await waitFor(actor, (snapshot) => calls.length === 3 || snapshot.value === "idle", {
      timeout: 5000,
    });
    expect(calls[2]!.forceDuplicate).toBe(false);
  });

  it("cancelling the warning returns to idle without creating anything", async () => {
    const { DuplicateItemApiError } = await import("../../src/services/api-client");
    let callCount = 0;
    const api = makeMockApi({
      createMusicItem: async () => {
        callCount += 1;
        throw new DuplicateItemApiError(duplicatePayload());
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SUBMIT_CLICKED", url: "https://example.com", pendingValues });
    await waitFor(actor, (snapshot) => snapshot.value === "duplicateOpen", { timeout: 5000 });

    actor.send({ type: "DUPLICATE_CANCELLED" });
    expect(actor.getSnapshot().value).toBe("idle");
    expect(actor.getSnapshot().context.duplicateWarning).toBeNull();
    expect(callCount).toBe(1);
  });
});

describe("add form machine — scan flow", () => {
  it("transitions to scanning state on SCAN_FILE_SELECTED", async () => {
    const api = makeMockApi({
      uploadReleaseImage: async () => ({ artworkUrl: "https://cdn.example.com/art.jpg" }),
      scanCover: async () => ({ artist: "Scanned Artist", title: "Scanned Title" }),
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SCAN_FILE_SELECTED", imageBase64: "base64data" });
    expect(actor.getSnapshot().value).toBe("scanning");
    expect(actor.getSnapshot().context.scanState).toBe("scanning");
  });

  it("returns to enteringManually with scan results on success from idle", async () => {
    const { waitFor } = await import("xstate");
    const api = makeMockApi({
      uploadReleaseImage: async () => ({ artworkUrl: "https://cdn.example.com/art.jpg" }),
      scanCover: async () => ({ artist: "Scanned Artist", title: "Scanned Title" }),
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SCAN_FILE_SELECTED", imageBase64: "base64data" });
    await waitFor(actor, (s) => s.value !== "scanning", { timeout: 5000 });

    const ctx = actor.getSnapshot().context;
    expect(actor.getSnapshot().value).toBe("enteringManually");
    expect(ctx.scanState).toBe("idle");
    expect(ctx.showSecondaryFields).toBe(true);
    expect(ctx.scanResult?.artist).toBe("Scanned Artist");
    expect(ctx.scanResult?.title).toBe("Scanned Title");
    expect(ctx.scanResult?.artworkUrl).toBe("https://cdn.example.com/art.jpg");
  });

  it("returns to enteringManually after scan when showSecondaryFields is true", async () => {
    const { waitFor } = await import("xstate");
    const api = makeMockApi({
      uploadReleaseImage: async () => ({ artworkUrl: "https://cdn.example.com/art.jpg" }),
      scanCover: async () => ({ artist: "Scanned Artist", title: "Scanned Title" }),
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    // Enter enteringManually by submitting with no URL
    actor.send({ type: "SUBMIT_CLICKED", url: "" });
    expect(actor.getSnapshot().value).toBe("enteringManually");

    actor.send({ type: "SCAN_FILE_SELECTED", imageBase64: "base64data" });
    await waitFor(actor, (s) => s.value !== "scanning", { timeout: 5000 });

    expect(actor.getSnapshot().value).toBe("enteringManually");
    expect(actor.getSnapshot().context.scanResult?.artist).toBe("Scanned Artist");
  });

  it("returns to idle with scanError on failure", async () => {
    const { waitFor } = await import("xstate");
    const api = makeMockApi({
      uploadReleaseImage: async () => {
        throw new Error("Upload failed");
      },
      scanCover: async () => {
        throw new Error("Scan failed");
      },
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SCAN_FILE_SELECTED", imageBase64: "base64data" });
    await waitFor(actor, (s) => s.value !== "scanning", { timeout: 5000 });

    const ctx = actor.getSnapshot().context;
    expect(actor.getSnapshot().value).toBe("idle");
    expect(ctx.scanState).toBe("idle");
    expect(ctx.scanResult).toBeNull();
    expect(ctx.scanError).toBeTruthy();
  });

  it("clears scan result on SCAN_RESULT_CONSUMED", async () => {
    const { waitFor } = await import("xstate");
    const api = makeMockApi({
      uploadReleaseImage: async () => ({ artworkUrl: "https://cdn.example.com/art.jpg" }),
      scanCover: async () => ({ artist: "Scanned Artist", title: "Scanned Title" }),
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SCAN_FILE_SELECTED", imageBase64: "base64data" });
    await waitFor(actor, (s) => s.value !== "scanning", { timeout: 5000 });

    expect(actor.getSnapshot().context.scanResult).not.toBeNull();
    actor.send({ type: "SCAN_RESULT_CONSUMED" });
    expect(actor.getSnapshot().context.scanResult).toBeNull();
    expect(actor.getSnapshot().context.scanError).toBeNull(); // ADD THIS
  });

  it("ignores SCAN_FILE_SELECTED while submitting", () => {
    const api = makeMockApi() as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();
    // Drive to submitting state
    actor.send({
      type: "SUBMIT_CLICKED",
      url: "https://example.com",
      pendingValues: {
        url: "https://example.com",
        title: "Test",
        artist: "Artist",
        itemType: "album",
        label: "",
        year: "",
        country: "",
        genre: "",
        catalogueNumber: "",
        notes: "",
        artworkUrl: "",
      },
    });
    expect(actor.getSnapshot().value).toBe("submitting");
    // Scanning should be ignored while submitting
    actor.send({ type: "SCAN_FILE_SELECTED", imageBase64: "base64" });
    expect(actor.getSnapshot().value).toBe("submitting"); // still submitting, not scanning
  });

  it("FORM_RESET clears scan-related fields", async () => {
    const api = makeMockApi({
      uploadReleaseImage: async () => ({ artworkUrl: "https://cdn.example.com/art.jpg" }),
      scanCover: async () => ({ artist: "Scanned Artist", title: "Scanned Title" }),
    }) as any;
    const actor = createActor(addFormMachine, { input: { api } }).start();

    actor.send({ type: "SCAN_FILE_SELECTED", imageBase64: "base64data" });
    await waitFor(actor, (s) => s.value !== "scanning", { timeout: 5000 });
    expect(actor.getSnapshot().context.scanResult).not.toBeNull();

    actor.send({ type: "FORM_RESET" });
    const ctx = actor.getSnapshot().context;
    expect(ctx.scanResult).toBeNull();
    expect(ctx.scanError).toBeNull();
    expect(ctx.pendingScanBase64).toBeNull();
  });
});

describe("add form machine — the home-screen Listen shortcut", () => {
  // The iOS Listen widget and the app icon's long-press quick action open the
  // app at `/?action=listen`; MainPage turns that into this one event on mount
  // (src/ui/logic/launch-action.ts, native/App/OTBLaunchActions.swift).
  const withStubbedRecorder = () =>
    addFormMachine.provide({
      // There's no microphone under `bun test`, so stand in for the recorder.
      actors: { recordAudio: fromCallback(() => {}) as any },
    });

  it("starts recording straight away", () => {
    const actor = createActor(withStubbedRecorder(), {
      input: { api: makeMockApi() as any },
    }).start();

    actor.send({ type: "RECOGNIZE_CLICKED" });

    expect(actor.getSnapshot().value).toBe("recording");
    expect(actor.getSnapshot().context.recognizeState).toBe("recording");
  });

  it("hands a captured clip to recognition", async () => {
    const actor = createActor(withStubbedRecorder(), {
      input: { api: makeMockApi({ recognizeMusic: async () => ({ recognized: false }) }) as any },
    }).start();

    actor.send({ type: "RECOGNIZE_CLICKED" });
    actor.send({ type: "AUDIO_CAPTURED", audioBase64: "clip", mimeType: "audio/webm" });

    expect(actor.getSnapshot().context.recognizeState).toBe("recognizing");
    await waitFor(actor, (s) => s.value === "idle", { timeout: 5000 });
    expect(actor.getSnapshot().context.recognizeError).toContain("Song not recognised");
  });
});

describe("app machine — browse panels", () => {
  it("opens sort panel on first toggle", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    actor.send({ type: "SORT_PANEL_TOGGLED" });
    expect(actor.getSnapshot().context.sortPanelOpen).toBe(true);
  });

  it("closes sort panel on second toggle", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    actor.send({ type: "SORT_PANEL_TOGGLED" });
    actor.send({ type: "SORT_PANEL_TOGGLED" });
    expect(actor.getSnapshot().context.sortPanelOpen).toBe(false);
  });

  it("BROWSE_PANELS_CLOSED closes the sort panel", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    actor.send({ type: "SORT_PANEL_TOGGLED" });
    actor.send({ type: "BROWSE_PANELS_CLOSED" });
    expect(actor.getSnapshot().context.sortPanelOpen).toBe(false);
  });
});

describe("app machine — version counters", () => {
  it("increments listVersion on FILTER_SELECTED", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    const v0 = actor.getSnapshot().context.listVersion;
    actor.send({ type: "FILTER_SELECTED", filter: "listened" });
    expect(actor.getSnapshot().context.listVersion).toBe(v0 + 1);
    expect(actor.getSnapshot().context.stackBarVersion).toBe(0); // unchanged
  });

  it("increments both versions on STACK_SELECTED", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    const v0 = actor.getSnapshot().context.listVersion;
    const s0 = actor.getSnapshot().context.stackBarVersion;
    actor.send({ type: "STACK_SELECTED", stackId: 1 });
    expect(actor.getSnapshot().context.listVersion).toBe(v0 + 1);
    expect(actor.getSnapshot().context.stackBarVersion).toBe(s0 + 1);
  });

  it("increments listVersion on SORT_UPDATED", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    const v0 = actor.getSnapshot().context.listVersion;
    actor.send({ type: "SORT_UPDATED", sort: "star-rating" });
    expect(actor.getSnapshot().context.listVersion).toBe(v0 + 1);
  });

  it("updates the query on SEARCH_UPDATED without bumping refresh versions", () => {
    // The list fetch and address-bar write debounce behind the query settling
    // (MainPage's search settle), so a keystroke bumps no refresh counter —
    // and the stack bar filters client-side, so it has nothing to refetch.
    const actor = createActor(appMachine, { input: {} }).start();
    actor.send({ type: "SEARCH_UPDATED", query: "dub" });
    const ctx = actor.getSnapshot().context;
    expect(ctx.searchQuery).toBe("dub");
    expect(ctx.listVersion).toBe(0);
    expect(ctx.stackBarVersion).toBe(0);
  });

  it("increments both versions on ITEM_CREATED when filter is to-listen", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    actor.send({ type: "FILTER_SELECTED", filter: "to-listen" });
    const v0 = actor.getSnapshot().context.listVersion;
    actor.send({ type: "ITEM_CREATED" });
    expect(actor.getSnapshot().context.listVersion).toBe(v0 + 1);
    expect(actor.getSnapshot().context.stackBarVersion).toBe(1);
  });

  it("does not increment listVersion on ITEM_CREATED when filter is listened", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    actor.send({ type: "FILTER_SELECTED", filter: "listened" });
    const v0 = actor.getSnapshot().context.listVersion;
    const s0 = actor.getSnapshot().context.stackBarVersion;
    actor.send({ type: "ITEM_CREATED" });
    expect(actor.getSnapshot().context.listVersion).toBe(v0); // no list re-render
    expect(actor.getSnapshot().context.stackBarVersion).toBe(s0 + 1); // stack bar still updates
  });

  it("increments listVersion on ITEM_CREATED when filter is all", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    actor.send({ type: "FILTER_SELECTED", filter: "all" });
    const v0 = actor.getSnapshot().context.listVersion;
    actor.send({ type: "ITEM_CREATED" });
    expect(actor.getSnapshot().context.listVersion).toBe(v0 + 1);
  });

  it("increments both versions on STACK_DELETED", () => {
    const actor = createActor(appMachine, { input: {} }).start();
    actor.send({ type: "STACK_DELETED", stackId: 1 });
    expect(actor.getSnapshot().context.listVersion).toBe(1);
    expect(actor.getSnapshot().context.stackBarVersion).toBe(1);
  });
});

describe("rating state machine", () => {
  it("marks a checked star as clearable when clicked again", () => {
    const state = transitionRatingState(initialRatingState, {
      type: "POINTER_DOWN_ON_CHECKED",
      itemId: 9,
      value: 3,
    });

    const clearResult = resolveRatingClick(state, 9, 3);
    expect(clearResult.shouldClear).toBe(true);
    expect(clearResult.state.clearCandidate).toBeNull();
  });

  it("does not clear when rating click does not match candidate", () => {
    const state = transitionRatingState(initialRatingState, {
      type: "POINTER_DOWN_ON_CHECKED",
      itemId: 9,
      value: 3,
    });

    const clearResult = resolveRatingClick(state, 9, 4);
    expect(clearResult.shouldClear).toBe(false);
    expect(clearResult.state.clearCandidate).toBeNull();
  });
});

describe("player state machine", () => {
  function makePlayer() {
    const calls: string[] = [];
    const actor = createActor(playerMachine, {
      input: {
        playAppleMusic: (kind: string, id: string) => calls.push(`play:${kind}:${id}`),
        stopAppleMusic: () => calls.push("stop"),
      },
    }).start();
    return { actor, calls };
  }

  it("starts idle with nothing playing", () => {
    const { actor } = makePlayer();
    expect(actor.getSnapshot().matches("idle")).toBe(true);
    expect(actor.getSnapshot().context.src).toBeNull();
    expect(actor.getSnapshot().context.apple).toBeNull();
  });

  it("plays an iframe source", () => {
    const { actor, calls } = makePlayer();
    actor.send({
      type: "LOAD_IFRAME",
      src: "https://bandcamp/x",
      label: "A — B",
      playerType: "audio",
    });
    const snap = actor.getSnapshot();
    expect(snap.matches("iframe")).toBe(true);
    expect(snap.context.src).toBe("https://bandcamp/x");
    expect(snap.context.apple).toBeNull();
    expect(calls).toEqual([]);
  });

  it("starts Apple Music playback on entry", () => {
    const { actor, calls } = makePlayer();
    actor.send({ type: "LOAD_APPLE_MUSIC", kind: "albums", id: "123", label: "A — B" });
    const snap = actor.getSnapshot();
    expect(snap.matches("appleMusic")).toBe(true);
    expect(snap.context.src).toBeNull();
    expect(snap.context.apple).toEqual({ kind: "albums", id: "123" });
    expect(calls).toEqual(["play:albums:123"]);
  });

  it("stops Apple Music when switching to a Bandcamp iframe", () => {
    const { actor, calls } = makePlayer();
    actor.send({ type: "LOAD_APPLE_MUSIC", kind: "albums", id: "123", label: "A" });
    actor.send({ type: "LOAD_IFRAME", src: "https://bandcamp/x", label: "B", playerType: "audio" });
    expect(actor.getSnapshot().matches("iframe")).toBe(true);
    expect(actor.getSnapshot().context.apple).toBeNull();
    // Apple Music was started, then stopped before the iframe took over.
    expect(calls).toEqual(["play:albums:123", "stop"]);
  });

  it("does not touch Apple Music when switching between iframe sources", () => {
    const { actor, calls } = makePlayer();
    actor.send({ type: "LOAD_IFRAME", src: "https://bandcamp/x", label: "A", playerType: "audio" });
    actor.send({ type: "LOAD_IFRAME", src: "https://youtube/y", label: "B", playerType: "video" });
    expect(actor.getSnapshot().context.src).toBe("https://youtube/y");
    expect(actor.getSnapshot().context.playerType).toBe("video");
    expect(calls).toEqual([]);
  });

  it("stops the old track and plays the new one when switching Apple Music releases", () => {
    const { actor, calls } = makePlayer();
    actor.send({ type: "LOAD_APPLE_MUSIC", kind: "albums", id: "1", label: "A" });
    actor.send({ type: "LOAD_APPLE_MUSIC", kind: "albums", id: "2", label: "B" });
    expect(actor.getSnapshot().context.apple).toEqual({ kind: "albums", id: "2" });
    expect(calls).toEqual(["play:albums:1", "stop", "play:albums:2"]);
  });

  it("stops Apple Music and returns to idle on STOP", () => {
    const { actor, calls } = makePlayer();
    actor.send({ type: "LOAD_APPLE_MUSIC", kind: "albums", id: "123", label: "A" });
    actor.send({ type: "STOP" });
    const snap = actor.getSnapshot();
    expect(snap.matches("idle")).toBe(true);
    expect(snap.context.src).toBeNull();
    expect(snap.context.apple).toBeNull();
    expect(snap.context.label).toBe("");
    expect(calls).toEqual(["play:albums:123", "stop"]);
  });

  it("tracks minimize and window toggling without affecting playback", () => {
    const { actor, calls } = makePlayer();
    actor.send({ type: "LOAD_IFRAME", src: "https://bandcamp/x", label: "A", playerType: "audio" });
    actor.send({ type: "MINIMIZE" });
    expect(actor.getSnapshot().context.minimized).toBe(true);
    actor.send({ type: "TOGGLE_WINDOW" });
    expect(actor.getSnapshot().context.minimized).toBe(false);
    expect(actor.getSnapshot().matches("iframe")).toBe(true);
    expect(calls).toEqual([]);
  });

  it("remembers the release behind playback so the window can link back", () => {
    const { actor } = makePlayer();
    actor.send({
      type: "LOAD_IFRAME",
      src: "https://bandcamp/x",
      label: "A",
      playerType: "audio",
      itemId: 42,
    });
    expect(actor.getSnapshot().context.itemId).toBe(42);

    actor.send({ type: "LOAD_APPLE_MUSIC", kind: "albums", id: "1", label: "B", itemId: 7 });
    expect(actor.getSnapshot().context.itemId).toBe(7);

    actor.send({ type: "STOP" });
    expect(actor.getSnapshot().context.itemId).toBeNull();
  });

  it("leaves the release unknown when playback starts without one", () => {
    const { actor } = makePlayer();
    actor.send({ type: "LOAD_IFRAME", src: "https://bandcamp/x", label: "A", playerType: "audio" });
    expect(actor.getSnapshot().context.itemId).toBeNull();
  });

  it("clears a minimized flag when new playback starts", () => {
    const { actor } = makePlayer();
    actor.send({ type: "LOAD_IFRAME", src: "https://bandcamp/x", label: "A", playerType: "audio" });
    actor.send({ type: "MINIMIZE" });
    expect(actor.getSnapshot().context.minimized).toBe(true);
    actor.send({ type: "LOAD_APPLE_MUSIC", kind: "albums", id: "1", label: "B" });
    expect(actor.getSnapshot().context.minimized).toBe(false);
  });
});
