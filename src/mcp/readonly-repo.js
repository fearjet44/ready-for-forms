/**
 * The only storage surface the read-only MCP server can see. Wrapping the repository
 * (instead of passing it through) means no code under src/mcp/ can reach write, signing,
 * voiding, user/secret, or signature-PNG methods.
 */
export const MCP_REPO_METHODS = Object.freeze([
  'listSubmissions',
  'getSubmission',
  'getSubmissionPdf',
  'listSubmissionSignatures',
  'getSubmissionStagePdf',
  'listLinkedSubmissions',
  'listAudit',
  'listBatches',
  'getBatch',
  'listBatchDocuments',
  'appendAudit',
]);

export function readOnlyMcpRepo(repo) {
  if (!repo) return null;
  const view = { dialect: repo.dialect };
  for (const name of MCP_REPO_METHODS) {
    if (typeof repo[name] === 'function') {
      view[name] = (...args) => repo[name](...args);
    }
  }
  return Object.freeze(view);
}
