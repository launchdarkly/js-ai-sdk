import 'dotenv/config';
import { initClient, shutdown } from '@launchdarkly/ai-node';
import * as agent from './examples/agent';
import * as bedrockAgents from './examples/bedrock-agents';
import * as bedrockMessages from './examples/bedrock-messages';
import * as claudeAgents from './examples/claude-agents';
import * as claudeMessages from './examples/claude-messages';
import * as conversation from './examples/conversation';
import * as googleAdkAgents from './examples/google-adk-agents';
import * as graph from './examples/graph';
import * as graphHistory from './examples/graph-history';
import * as graphStreaming from './examples/graph-streaming';
import * as history from './examples/history';
import * as judge from './examples/judge';
import * as langchain from './examples/langchain';
import * as langchainAgents from './examples/langchain-agents';
import * as langchainMessages from './examples/langchain-messages';
import * as langchainThinking from './examples/langchain-thinking';
import * as litellm from './examples/litellm';
import * as litellmAgents from './examples/litellm-agents';
import * as litellmMessages from './examples/litellm-messages';
import * as nativeGraph from './examples/native-graph';
import * as nativeGraphLangchain from './examples/native-graph-langchain';
import * as nativeGraphVercel from './examples/native-graph-vercel';
import * as openaiAgents from './examples/openai-agents';
import * as openaiMessages from './examples/openai-messages';
import * as openaiOnly from './examples/openai-only';
import * as streaming from './examples/streaming';
import * as vercelAgents from './examples/vercel-agents';
import * as vercelDirect from './examples/vercel-direct';
import * as vercelEvaluate from './examples/vercel-evaluate';
import * as vercelMessages from './examples/vercel-messages';

type Example =
  | 'agent'
  | 'bedrock-agents'
  | 'bedrock-messages'
  | 'claude-agents'
  | 'claude-messages'
  | 'google-adk-agents'
  | 'graph'
  | 'graph-history'
  | 'graph-streaming'
  | 'conversation'
  | 'history'
  | 'judge'
  | 'langchain'
  | 'langchain-agents'
  | 'langchain-messages'
  | 'langchain-thinking'
  | 'litellm'
  | 'litellm-agents'
  | 'litellm-messages'
  | 'native-graph'
  | 'native-graph-langchain'
  | 'native-graph-vercel'
  | 'openai-agents'
  | 'openai-messages'
  | 'openai-only'
  | 'streaming'
  | 'vercel-agents'
  | 'vercel-direct'
  | 'vercel-evaluate'
  | 'vercel-messages';

const EXAMPLES: Record<Example, { run: (key: string, userInput: string) => Promise<void> }> = {
  agent: agent,
  'bedrock-agents': bedrockAgents,
  'bedrock-messages': bedrockMessages,
  'claude-agents': claudeAgents,
  'claude-messages': claudeMessages,
  conversation: conversation,
  'google-adk-agents': googleAdkAgents,
  graph: graph,
  'graph-history': graphHistory,
  'graph-streaming': graphStreaming,
  history: history,
  judge: judge,
  langchain: langchain,
  'langchain-agents': langchainAgents,
  'langchain-messages': langchainMessages,
  'langchain-thinking': langchainThinking,
  litellm,
  'litellm-agents': litellmAgents,
  'litellm-messages': litellmMessages,
  'native-graph': nativeGraph,
  'native-graph-langchain': nativeGraphLangchain,
  'native-graph-vercel': nativeGraphVercel,
  'openai-agents': openaiAgents,
  'openai-messages': openaiMessages,
  'openai-only': openaiOnly,
  streaming: streaming,
  'vercel-agents': vercelAgents,
  'vercel-direct': vercelDirect,
  'vercel-evaluate': vercelEvaluate,
  'vercel-messages': vercelMessages,
};

function parseArgs(): { example: Example; key: string; userInput: string } {
  const [example, key, userInput] = process.argv.slice(2);
  const trimmed = example?.trim() as Example;
  return {
    example: trimmed in EXAMPLES ? trimmed : 'agent',
    key: key?.trim() ?? 'launch-darkly-documentation-summarizer',
    userInput: userInput?.trim() ?? 'What is the launchdarkly AI SDK?',
  };
}

async function main() {
  const { example, key, userInput } = parseArgs();
  // Initialize before running an example. Lazy init would otherwise happen inside the first SDK
  // call — after `withConversationId` has already tried to bind — and the OTel context manager it
  // registers would not exist yet, so the first run's spans would carry no conversation id.
  await initClient();
  await EXAMPLES[example].run(key, userInput);
  await shutdown();
}

main().catch(async (err) => {
  process.stdout.write('\n');
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  // Flush before exiting. A failed run is exactly when its trace is most worth having, and the
  // BatchSpanProcessor drops everything it is holding if the process exits without a shutdown —
  // so error runs used to produce no telemetry at all.
  try {
    await shutdown();
  } catch {
    // Never let a shutdown failure mask the original error.
  }
  process.exit(1);
});
