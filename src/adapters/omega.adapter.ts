import path from "node:path";
import {
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  createWorkflowCheckpointer,
  defineWorkflow,
  echoModel,
  FileWorkflowRunStore,
  inputStep,
  jsonObjectSchema,
  type JsonObject,
  type ModelProvider,
  type OmegaAgent,
  type OmegaApp,
  type OmegaWorkflow,
  outputStep,
  tool,
  type ToolDefinition,
  toolStep,
  type WorkflowCheckpointer
} from "@future-agi/omega-core";

export interface NightOpsOmegaCrew {
  readonly app: OmegaApp;
  readonly checkpointer: WorkflowCheckpointer;
  readonly store: FileWorkflowRunStore;
  readonly modelId: string;
  readonly agents: {
    readonly techDebtInspector: OmegaAgent;
    readonly codingCoordinator: OmegaAgent;
    readonly qualityGuardian: OmegaAgent;
  };
}

export function resolveOmegaProvider(
  modelSpec: string,
  apiKey: string
): { provider: ModelProvider; modelId: string } {
  if (!apiKey || modelSpec === "echo") {
    return { provider: echoModel(), modelId: "echo" };
  }
  const envWithKeys: Record<string, string | undefined> = {
    ...process.env,
    GEMINI_API_KEY: apiKey,
    GOOGLE_API_KEY: apiKey
  };
  const provider = createProviderFromModel(modelSpec, {
    apiKey,
    env: envWithKeys
  });
  return { provider, modelId: provider.id };
}

export function createNightOpsOmegaCrew(options: {
  omegaModel: string;
  apiKey: string;
  runsDir: string;
  runId: string;
  tools?: readonly ToolDefinition[];
}): NightOpsOmegaCrew {
  const { provider, modelId } = resolveOmegaProvider(options.omegaModel, options.apiKey);

  const techDebtInspector = agent({
    id: "tech-debt-inspector",
    name: "NightOps Tech Debt Inspector",
    model: modelId,
    instructions:
      "You are the NightOps Tech Debt Inspector. Summarize the highest-priority SonarQube findings selected for this patrol cycle in 2 concise sentences, highlighting why fixing them improves reliability or security.",
    handoffs: ["coding-coordinator"],
    tools: []
  });

  const codingCoordinator = agent({
    id: "coding-coordinator",
    name: "NightOps Coding Coordinator",
    model: modelId,
    instructions:
      "You supervise headless Sonar Tirion coding workers inside isolated Git worktrees and hand off completed patches to the Quality Guardian.",
    handoffs: ["quality-guardian"],
    tools: []
  });

  const qualityGuardian = agent({
    id: "quality-guardian",
    name: "NightOps Quality Guardian",
    model: modelId,
    instructions:
      "You are the NightOps Quality Guardian. Review the cycle's test, build, anti-cheat diff check, and SonarQube Cloud PR Quality Gate outcome and produce a concise 2-sentence audit verdict.",
    tools: []
  });

  const workflowStorePath = path.join(
    options.runsDir,
    options.runId,
    "omega-workflow-runs.json"
  );
  const store = new FileWorkflowRunStore(workflowStorePath);
  const checkpointer = createWorkflowCheckpointer({ store });

  const app = createOmega({
    providers: [provider],
    agents: [techDebtInspector, codingCoordinator, qualityGuardian],
    tools: [...(options.tools ?? [])]
  });

  return {
    app,
    checkpointer,
    store,
    modelId,
    agents: {
      techDebtInspector,
      codingCoordinator,
      qualityGuardian
    }
  };
}

export function buildPatrolCycleOmegaWorkflow(options: {
  crew: NightOpsOmegaCrew;
  executeCycleStep: () => Promise<JsonObject>;
}): OmegaWorkflow {
  const runCycleTool = tool({
    name: "execute_patrol_cycle_tasks",
    description:
      "Sync open PRs, triage open SonarQube issues, invoke headless Tirion in isolated git worktrees, verify tests/build/SonarQube gate, and open verified PRs.",
    inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
    annotations: {
      title: "Execute Patrol Cycle Tasks",
      readOnly: false,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: { mode: "never", reason: "Guarded by DiffGuard, Tests, and SonarQube Gate" }
    },
    execute: async () => options.executeCycleStep()
  });

  return defineWorkflow({
    id: "nightops-patrol-cycle",
    name: "NightOps Patrol Cycle Workflow",
    protocol: "handoff-review",
    steps: [
      inputStep("cycle_input"),
      toolStep("remediate_and_verify", runCycleTool, { arguments: {} }),
      agentStep("guardian_audit", options.crew.agents.qualityGuardian),
      outputStep("cycle_output")
    ]
  });
}
