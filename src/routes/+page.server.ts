import type { PageServerLoad } from "./$types";
import {
  capInitialItems,
  fetchInitialItems,
  fetchInitialStacks,
} from "../../app/queries/main-page-data";

export const load: PageServerLoad = async () => {
  const [allItems, stacks] = await Promise.all([fetchInitialItems(null), fetchInitialStacks()]);
  const { items, truncated } = capInitialItems(allItems);

  return {
    items,
    stacks,
    stackId: null,
    itemsTruncated: truncated,
  };
};
