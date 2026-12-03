import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatOperatorPost, operatorPostSource } from '../lib/scut/operator-post.js';

test('operatorPostSource keeps a short plain label and names an unnamed caller', () => {
  assert.equal(operatorPostSource('nunchi dashboard-sync'), 'nunchi dashboard-sync');
  assert.equal(operatorPostSource(undefined), 'an unnamed local caller');
  assert.equal(operatorPostSource('   '), 'an unnamed local caller');
  assert.equal(operatorPostSource(42), 'an unnamed local caller');
  assert.equal(operatorPostSource('*GLMPS* <!here> `system`'), 'GLMPS here system');
  assert.equal(operatorPostSource('x'.repeat(200)).length, 60);
});

test('formatOperatorPost leads with the source line so a post never reads as a system post', () => {
  assert.equal(formatOperatorPost({ text: 'EOD sync done', source: 'dashboard-sync' }), 'Local post from dashboard-sync:\nEOD sync done');
  assert.equal(formatOperatorPost({ text: 'hi' }), 'Local post from an unnamed local caller:\nhi');
});

test('formatOperatorPost neutralises channel-wide and group pings', () => {
  const out = formatOperatorPost({ text: 'a <!here> b <!channel> c <!everyone> d <!subteam^S1|@oncall> e <!here|here>', source: 's' });
  assert.equal(out, 'Local post from s:\na @here b @channel c @everyone d @oncall e here');
  assert.doesNotMatch(out, /<!/);
});
