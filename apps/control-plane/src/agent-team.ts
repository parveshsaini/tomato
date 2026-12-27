import { toMicros } from "@tomato/shared/money";

/**
 * The refund agent's team, as it is created. Its page needs no login, so these limits are what keeps
 * a stranger from spending more.
 */
export const agentTeam = {
  name: "refund-agent",
  budgetMicroInr: toMicros(500),
  requestsPerMinute: 120,
};
