/**
 * The only storage surface the bot listener can see. Wrapping the repository (instead of passing it
 * through) means no code under src/bot/ can reach a write method, a PDF blob or a signature image.
 */
export const BOT_REPO_METHODS = Object.freeze(['listBatches', 'getBatch', 'listBatchDocuments']);

export function readOnlyRepo(repo) {
  const view = { dialect: repo.dialect };
  for (const name of BOT_REPO_METHODS) view[name] = (...args) => repo[name](...args);
  return Object.freeze(view);
}
