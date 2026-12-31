import { expect, it } from "vitest";
import { readReleaseChecksWorkflow, readWorkflow } from "./ci-workflow.test-support.js";

const acceptancePath = ".github/workflows/package-acceptance.yml";
const telegramPath = ".github/workflows/npm-telegram-beta-e2e.yml";

it("forwards the opt-in hosted selector through both release workflow calls", () => {
  const checks = readReleaseChecksWorkflow();
  const acceptance = readWorkflow(acceptancePath);
  const telegram = readWorkflow(telegramPath);
  const optional = { type: "boolean", required: false, default: false };

  expect(checks.jobs.package_acceptance_release_checks).toMatchObject({
    uses: `./${acceptancePath}`,
    with: { beta2_hosted: "${{ needs.resolve_target.outputs.beta2_hosted == 'true' }}" },
  });
  expect(acceptance.on.workflow_call.inputs.beta2_hosted).toMatchObject(optional);
  expect(acceptance.jobs.package_telegram).toMatchObject({
    uses: `./${telegramPath}`,
    with: { beta2_hosted: "${{ inputs.beta2_hosted || false }}" },
  });
  expect(telegram.on.workflow_call.inputs.beta2_hosted).toMatchObject(optional);
  expect(telegram.on.workflow_dispatch.inputs.beta2_hosted).toMatchObject(optional);
  expect(telegram.jobs.run_package_telegram_e2e["runs-on"]).toContain(
    "inputs.beta2_hosted && github.repository == 'openclaw/openclaw'",
  );
});
