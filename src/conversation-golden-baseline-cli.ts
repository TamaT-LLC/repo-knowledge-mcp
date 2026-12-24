import { runConversationGoldenBaselineCli } from "./conversation-golden-baseline-command.js";

process.exitCode = await runConversationGoldenBaselineCli(
  process.argv.slice(2),
);
