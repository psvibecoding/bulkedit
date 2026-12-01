import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planChange, remainingTrialDays, FULL_TRIAL_DAYS } from './billing.js';

const DAY = 86400000;
const NOW = Date.parse('2026-11-26T01:00:00Z');
const sub = (name, { trialDays = 7, createdAt = NOW - 2 * 60000 } = {}) => ({
  id: 'gid://shopify/AppSubscription/1',
  name,
  status: 'ACTIVE',
  trialDays,
  createdAt: new Date(createdAt).toISOString(),
});

test('new store with no subscription gets the full trial', () => {
  assert.deepEqual(planChange({ activeSubs: [], storePlan: 'pending', planName: 'Lederly Pro', now: NOW }),
    { trialDays: FULL_TRIAL_DAYS });
});

test('store whose access ended gets no trial', () => {
  assert.deepEqual(planChange({ activeSubs: [], storePlan: 'expired', planName: 'Lederly Pro', now: NOW }),
    { trialDays: 0 });
});

test('choosing the plan already active creates nothing (the 2026-11-26 double charge)', () => {
  const r = planChange({ activeSubs: [sub('Lederly Pro')], storePlan: 'pro', planName: 'Lederly Pro', now: NOW });
  assert.equal(r.alreadyActive, true);
  assert.equal(r.subscriptionId, 'gid://shopify/AppSubscription/1');
  assert.equal(r.trialDays, undefined);
});

test('changing plan two minutes into the trial keeps the whole trial', () => {
  const r = planChange({ activeSubs: [sub('Lederly Pro')], storePlan: 'pro', planName: 'Lederly Basic', now: NOW });
  assert.deepEqual(r, { trialDays: 7 });
});

test('changing plan on day 3 of the trial keeps the days left', () => {
  const r = planChange({
    activeSubs: [sub('Lederly Basic', { createdAt: NOW - 3 * DAY })],
    storePlan: 'basic', planName: 'Lederly Pro', now: NOW,
  });
  assert.deepEqual(r, { trialDays: 4 });
});

test('a part day left still counts as a day', () => {
  assert.equal(remainingTrialDays(sub('Lederly Pro', { createdAt: NOW - 7 * DAY + 3600000 }), NOW), 1);
});

test('changing plan after the trial ended gets no trial', () => {
  const r = planChange({
    activeSubs: [sub('Lederly Basic', { createdAt: NOW - 40 * DAY })],
    storePlan: 'basic', planName: 'Lederly Pro', now: NOW,
  });
  assert.deepEqual(r, { trialDays: 0 });
});

test('a subscription that never had a trial gives none', () => {
  const r = planChange({
    activeSubs: [sub('Lederly Basic', { trialDays: 0 })],
    storePlan: 'basic', planName: 'Lederly Pro', now: NOW,
  });
  assert.deepEqual(r, { trialDays: 0 });
});
