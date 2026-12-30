import { assign, createMachine } from "xstate";
import type {
  ListenStatus,
  MusicItemSort,
  MusicItemSortDirection,
  StackWithCount,
} from "../../../domain/types";

export interface AppContext {
  currentFilter: ListenStatus | "all" | "scheduled";
  currentStack: number | null;
  searchQuery: string;
  currentSort: MusicItemSort;
  currentSortDirection: MusicItemSortDirection;
  stacks: StackWithCount[];
  isReady: boolean;
  stackManageOpen: boolean;
  sortPanelOpen: boolean;
  listVersion: number;
  stackBarVersion: number;
}

export type AppEvent =
  | { type: "APP_READY" }
  | { type: "FILTER_SELECTED"; filter: ListenStatus | "all" | "scheduled" }
  | { type: "STACK_SELECTED"; stackId: number }
  | { type: "STACK_SELECTED_ALL" }
  | { type: "SEARCH_UPDATED"; query: string }
  | { type: "SORT_UPDATED"; sort: MusicItemSort }
  | { type: "SORT_DIRECTION_UPDATED"; direction: MusicItemSortDirection }
  | { type: "STACKS_LOADED"; stacks: StackWithCount[] }
  | { type: "STACK_MANAGE_TOGGLED" }
  | { type: "STACK_DELETED"; stackId: number }
  | { type: "SORT_PANEL_TOGGLED" }
  | { type: "BROWSE_PANELS_CLOSED" }
  | { type: "ITEM_CREATED" }
  | { type: "LIST_REFRESH" }
  | {
      type: "VIEW_RESTORED";
      stackId: number | null;
      filter: ListenStatus | "all" | "scheduled";
      searchQuery: string;
      sort: MusicItemSort;
      sortDirection: MusicItemSortDirection;
    }
  | { type: "REMINDERS_READY"; itemIds: number[] };

/** Seed for server-rendered pages (the whole browsing view comes from the URL). */
export interface AppInput {
  stacks?: StackWithCount[];
  currentStack?: number | null;
  currentFilter?: ListenStatus | "all" | "scheduled";
  searchQuery?: string;
  currentSort?: MusicItemSort;
  currentSortDirection?: MusicItemSortDirection;
  /**
   * Set when the seeded view differs from what the server rendered, so the
   * client refetches the list on mount instead of showing the default one.
   */
  needsListRefresh?: boolean;
}

export const appMachine = createMachine({
  types: {} as { context: AppContext; events: AppEvent; input: AppInput },
  context: ({ input }) => ({
    currentFilter:
      input?.currentFilter ??
      (input?.currentStack != null ? ("all" as const) : ("listened" as const)),
    currentStack: input?.currentStack ?? null,
    searchQuery: input?.searchQuery ?? "",
    currentSort: input?.currentSort ?? ("date-added" as const),
    currentSortDirection: input?.currentSortDirection ?? ("desc" as const),
    stacks: input?.stacks ?? [],
    isReady: false,
    stackManageOpen: false,
    sortPanelOpen: false,
    listVersion: input?.needsListRefresh ? 1 : 0,
    stackBarVersion: 0,
  }),
  on: {
    APP_READY: {
      actions: assign(({ context }) => ({
        isReady: true,
        // Refresh list and stacks once after hydration. A service-worker-cached
        // shell (public/sw.js) can be a launch behind, and without this a
        // default-view library of <= SSR_ITEM_LIMIT releases would never catch
        // up with changes made while the app was closed. Raise to at least 1
        // rather than increment so a refresh already flagged by
        // needsListRefresh (listVersion 1) isn't started twice.
        listVersion: Math.max(context.listVersion, 1),
        stackBarVersion: Math.max(context.stackBarVersion, 1),
      })),
    },
    FILTER_SELECTED: {
      actions: assign(({ context, event }) => ({
        currentFilter: event.filter,
        listVersion: context.listVersion + 1,
      })),
    },
    STACK_SELECTED: {
      actions: assign(({ context, event }) => ({
        currentStack: event.stackId,
        currentFilter: "all",
        listVersion: context.listVersion + 1,
        stackBarVersion: context.stackBarVersion + 1,
      })),
    },
    STACK_SELECTED_ALL: {
      actions: assign(({ context }) => ({
        currentStack: null,
        listVersion: context.listVersion + 1,
        stackBarVersion: context.stackBarVersion + 1,
      })),
    },
    // Only the query moves. Typing updates the input and the stack bar's
    // client-side filter instantly, while the expensive reactions — the list
    // fetch and the address-bar write — wait for the query to settle in
    // MainPage, so a keystroke costs neither a request nor a navigation.
    SEARCH_UPDATED: {
      actions: assign(({ event }) => ({
        searchQuery: event.query,
      })),
    },
    SORT_UPDATED: {
      actions: assign(({ context, event }) => ({
        currentSort: event.sort,
        listVersion: context.listVersion + 1,
      })),
    },
    SORT_DIRECTION_UPDATED: {
      actions: assign(({ context, event }) => ({
        currentSortDirection: event.direction,
        listVersion: context.listVersion + 1,
      })),
    },
    STACKS_LOADED: {
      actions: assign(({ event }) => ({ stacks: event.stacks })),
    },
    STACK_MANAGE_TOGGLED: {
      actions: assign(({ context }) => ({ stackManageOpen: !context.stackManageOpen })),
    },
    STACK_DELETED: {
      actions: assign(({ context, event }) => ({
        currentStack: context.currentStack === event.stackId ? null : context.currentStack,
        stacks: context.stacks.filter((stack) => stack.id !== event.stackId),
        listVersion: context.listVersion + 1,
        stackBarVersion: context.stackBarVersion + 1,
      })),
    },
    ITEM_CREATED: {
      actions: assign(({ context }) => ({
        listVersion:
          context.currentFilter === "all" || context.currentFilter === "to-listen"
            ? context.listVersion + 1
            : context.listVersion,
        stackBarVersion: context.stackBarVersion + 1,
      })),
    },
    SORT_PANEL_TOGGLED: {
      actions: assign(({ context }) => ({
        sortPanelOpen: !context.sortPanelOpen,
      })),
    },
    BROWSE_PANELS_CLOSED: {
      actions: assign({ sortPanelOpen: false }),
    },
    LIST_REFRESH: {
      actions: assign(({ context }) => ({ listVersion: context.listVersion + 1 })),
    },
    // The address bar moved under us (browser back/forward across list URLs):
    // adopt the whole view it describes rather than just the stack scope.
    VIEW_RESTORED: {
      actions: assign(({ context, event }) => ({
        currentStack: event.stackId,
        currentFilter: event.filter,
        searchQuery: event.searchQuery,
        currentSort: event.sort,
        currentSortDirection: event.sortDirection,
        listVersion: context.listVersion + 1,
        stackBarVersion: context.stackBarVersion + 1,
      })),
    },
    REMINDERS_READY: {},
  },
});
