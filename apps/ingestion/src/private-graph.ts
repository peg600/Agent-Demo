// LangChain may install callbacks from process environment even with no
// checkpointer. Reject inherited debug/export settings before invoking a graph.
export function ensurePrivateGraph(env = process.env) {
  for (const name of [
    'LANGCHAIN_VERBOSE',
    'LANGCHAIN_DEBUG',
    'LANGSMITH_TRACING',
    'LANGSMITH_TRACING_V2',
    'LANGCHAIN_TRACING',
    'LANGCHAIN_TRACING_V2',
  ]) {
    if (!/^(?:false|0|off)?$/i.test(env[name]?.trim() ?? ''))
      throw new Error('Disable external LangChain tracing for ingestion');
  }
}
