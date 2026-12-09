// server/lib/scut/releases-channel.js
// The standing #glmps-releases channel (card glmps-2-0-259, spec
// docs/specs/glmps-2-0-259-release-approve-button.md). Public release
// requests post here with an Approve button. It is never a ticket channel, so
// close, hide and reopen never touch it, and a message typed here gets the
// release state back from the server: no ticket, no session, no model.
import fs from 'node:fs';
import path from 'node:path';
import { formatTime } from '../../../web/shared/time-format.js';

export const RELEASES_CHANNEL_NAME = 'glmps-releases';
const FILE = 'releases-channel.json';

const filePath = (stateDir) => path.join(stateDir, 'scut', FILE);
const code = (e) => e?.code ?? e?.data?.error ?? null;

export function readReleasesChannel(stateDir) {
  try {
    const id = JSON.parse(fs.readFileSync(filePath(stateDir), 'utf8'))?.id;
    return typeof id === 'string' && id ? id : null;
  } catch { return null; }
}

function writeReleasesChannel(stateDir, id) {
  fs.mkdirSync(path.dirname(filePath(stateDir)), { recursive: true });
  fs.writeFileSync(filePath(stateDir), JSON.stringify({ id }, null, 2));
}

async function findByName(web, name) {
  let cursor = null;
  do {
    const r = await web.conversationsList({ types: 'public_channel', ...(cursor ? { cursor } : {}) });
    const hit = (r?.channels ?? []).find((c) => c.name === name);
    if (hit) return hit;
    cursor = r?.response_metadata?.next_cursor || null;
  } while (cursor);
  return null;
}

/**
 * ensure() returns the channel id, creating the channel and inviting the
 * operators the first time. A channel of that name the bot is not in is
 * refused rather than joined, so a channel someone else made cannot become
 * the place releases are approved.
 */
export function createReleasesChannel({ stateDir, web, getOperators = () => [], name = RELEASES_CHANNEL_NAME }) {
  let inFlight = null;
  async function make() {
    let id = null;
    try {
      id = (await web.conversationsCreate(name))?.channel?.id ?? null;
    } catch (e) {
      if (code(e) !== 'name_taken') throw e;
      const found = await findByName(web, name);
      if (!found) throw new Error(`#${name} is taken but could not be found`);
      if (!found.is_member) throw new Error(`#${name} already exists and the bot is not in it`);
      id = found.id;
    }
    if (!id) throw new Error(`creating #${name} returned no channel id`);
    const users = getOperators().filter(Boolean);
    if (users.length) {
      try { await web.conversationsInvite({ channel: id, users: users.join(',') }); }
      catch (e) { if (code(e) !== 'already_in_channel') throw e; }
    }
    writeReleasesChannel(stateDir, id);
    return id;
  }
  return {
    id: () => readReleasesChannel(stateDir),
    async ensure() {
      const have = readReleasesChannel(stateDir);
      if (have) return have;
      inFlight = inFlight ?? make().finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}

/**
 * The answer to any message typed in the releases channel. Pure: `state` is
 * the public-release view, `requestStatus(id)` the approvals module's status.
 */
export function releasesStatusText({ state, requestStatus = () => null, now = Date.now() } = {}) {
  const s = state ?? {};
  const lines = [];
  const req = s.request;
  const status = req?.id ? requestStatus(req.id) : null;
  if (req?.failed) {
    lines.push(`v${req.version} was approved but its publish failed: ${String(req.failed.reason ?? 'no reason recorded').slice(0, 300)}. Fix it and ask any agent to re-ask (POST /api/public-release/reask).`);
  } else if (req && status === 'pending') {
    lines.push(`Waiting for your approval: v${req.version}, until ${formatTime(req.expiresAt, { now })}. Tap Approve on its message in this channel.`);
  } else if (req && status === 'used') {
    lines.push(`v${req.version} was approved and is publishing; the outcome posts in its thread.`);
  } else if (req && status === 'expired') {
    lines.push(`The request for v${req.version} expired unapproved. It is asked again on the next re-ask.`);
  } else if (s.prepare && !s.prepare.finished) {
    lines.push(`v${s.prepare.version} is being prepared; its Approve request posts here when the checks pass.`);
  } else if (s.prepare?.finished && !s.prepare.finished.ok) {
    lines.push(`v${s.prepare.version} failed its checks: ${String(s.prepare.finished.reason ?? 'no reason recorded').slice(0, 300)}`);
  } else if (s.pending) {
    lines.push(`v${s.pending.version} is waiting for a green full test run before it is prepared.`);
  } else {
    lines.push('Nothing is waiting for a public release.');
  }
  if (s.published?.version) lines.push(`Last public release: v${s.published.version}, ${formatTime(s.published.ts, { now })}.`);
  if (s.latest?.version) lines.push(`Latest internal release: v${s.latest.version}.`);
  return lines.join('\n');
}
