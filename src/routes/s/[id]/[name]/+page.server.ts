import type { PageServerLoad } from "./$types";
import {
  capInitialItems,
  fetchInitialItems,
  fetchInitialStacks,
} from "../../../../../app/queries/main-page-data";

export const load: PageServerLoad = async ({ params }) => {
  const stackId = Number(params.id);
  const validStackId = Number.isInteger(stackId) && stackId > 0 ? stackId : null;

  const [allItems, stacks] = await Promise.all([
    fetchInitialItems(validStackId),
    fetchInitialStacks(),
  ]);
  return {
    items: capInitialItems(allItems),
    stacks,
    stackId: validStackId,
  };
};
