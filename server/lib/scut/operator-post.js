// POST /api/scut/operator-post trusts any loopback caller, agent sessions included
// (card glmps-2-0-247). Every post therefore names its source on a first line and
// cannot ping the whole channel, so an injected agent's text never reads as a
// system post. The mention flag stays the only way to ping the operator.

const UNNAMED = 'an unnamed local caller';
const MAX_SOURCE = 60;

export function operatorPostSource(source) {
  if (typeof source !== 'string') return UNNAMED;
  const clean = source.replace(/[^A-Za-z0-9 ._:/-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_SOURCE).trim();
  return clean || UNNAMED;
}

// Slack special tokens: <!here>, <!channel>, <!everyone>, <!subteam^ID|@name>,
// each with an optional |label. The label (or @name) is kept as plain text.
function neutralisePings(text) {
  return text.replace(/<!([^>|]*)(?:\|([^>]*))?>/g, (_m, name, label) => {
    if (label) return label;
    const base = name.split('^')[0];
    return base === 'subteam' ? '@group' : `@${base}`;
  });
}

export function formatOperatorPost({ text, source }) {
  return `Local post from ${operatorPostSource(source)}:\n${neutralisePings(text)}`;
}
