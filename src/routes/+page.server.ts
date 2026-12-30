import type { PageServerLoad } from "./$types";
import {
  capInitialItems,
  fetchInitialItems,
  fetchInitialStacks,
} from "../../app/queries/main-page-data";

export const load: PageServerLoad = async () => {
  const [allItems, stacks] = await Promise.all([fetchInitialItems(null), fetchInitialStacks()]);

  return {
    items: capInitialItems(allItems),
    stacks,
    stackId: null,
  };
};
