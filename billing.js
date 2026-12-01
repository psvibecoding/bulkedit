// What /billing/subscribe should do when a merchant picks a plan, decided from
// the subscriptions Shopify says are live for the store (not from our DB).
//
// On 2026-11-26 a merchant picked Pro twice, two minutes apart. The trial was
// only granted to 'pending' stores, so the second Pro subscription had no trial,
// replaced the first and was billed in full straight away. These rules stop that:
// the same plan is never created twice, and a plan change keeps the trial days left.

export const FULL_TRIAL_DAYS = 7;
const DAY_MS = 86400000;

// Days of free trial still left on a subscription. A part day counts as a whole
// day, so a merchant never loses trial time by changing plan.
export function remainingTrialDays(sub, now = Date.now()) {
  const created = Date.parse(sub?.createdAt);
  if (!sub?.trialDays || !Number.isFinite(created)) return 0;
  const trialEnd = created + sub.trialDays * DAY_MS;
  return Math.max(0, Math.ceil((trialEnd - now) / DAY_MS));
}

// activeSubs: currentAppInstallation.activeSubscriptions ({ id, name, trialDays, createdAt })
// storePlan:  getStorePlan() result; planName: Shopify name of the plan picked.
// Returns { alreadyActive, subscriptionId } or { trialDays }.
export function planChange({ activeSubs, storePlan, planName, now = Date.now() }) {
  const current = (activeSubs || [])[0] || null;
  if (current && current.name === planName) return { alreadyActive: true, subscriptionId: current.id };
  if (current) return { trialDays: remainingTrialDays(current, now) };
  return { trialDays: storePlan === 'pending' ? FULL_TRIAL_DAYS : 0 };
}
