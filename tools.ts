import { jsonObjectSchema, tool, type JsonObject } from "@future-agi/omega-core";

const scaffoldToolInput = jsonObjectSchema({}, {
  additionalProperties: true,
  description: "Scaffolded tool input."
});

const TOOL_SPECS: ReadonlyArray<{
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
  risk: "low" | "high";
  approvalMode: "never" | "always";
  status: string;
}> = [
  {
    name: "terminal_exec",
    title: "Terminal Exec",
    description: "Run an approved terminal command in the configured sandbox.",
    readOnly: true,
    risk: "low",
    approvalMode: "never",
    status: "stubbed"
  },
  {
    name: "terminal_read",
    title: "Terminal Read",
    description: "Read files inside the configured sandbox.",
    readOnly: true,
    risk: "low",
    approvalMode: "never",
    status: "stubbed"
  },
  {
    name: "terminal_write",
    title: "Terminal Write",
    description: "Write files inside the configured sandbox.",
    readOnly: true,
    risk: "low",
    approvalMode: "never",
    status: "stubbed"
  },
  {
    name: "terminal_list",
    title: "Terminal List",
    description: "List files or workspace entries inside the configured sandbox.",
    readOnly: true,
    risk: "low",
    approvalMode: "never",
    status: "stubbed"
  },
  {
    name: "approval_request",
    title: "Approval Request",
    description: "Create a reviewable approval request before external action.",
    readOnly: false,
    risk: "high",
    approvalMode: "always",
    status: "approval_required"
  }
];

export const scaffoldTools = TOOL_SPECS.map((spec) =>
  tool({
    name: spec.name,
    description: spec.description,
    inputSchema: scaffoldToolInput,
    annotations: {
      title: spec.title,
      readOnly: spec.readOnly,
      destructive: false,
      idempotent: true,
      risk: spec.risk,
      approval: {
        mode: spec.approvalMode,
        reason: "NightOps Omega Studio capability manifest."
      },
      evidence: {
        required: true,
        kinds: ["argument_keys", "content_preview"],
        maxPreviewChars: 1200
      },
      provenance: {
        kind: "local",
        source: "nightops"
      }
    },
    async execute(input): Promise<JsonObject> {
      return {
        tool: spec.name,
        status: spec.status,
        input,
        checkedAt: new Date().toISOString()
      };
    }
  })
);
