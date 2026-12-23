import assert from 'node:assert/strict';
import { test } from 'node:test';

import { captionsToText, pickTrack } from '../src/captions.ts';
import { track, vtt } from './google.ts';

const pick = (...tracks: ReturnType<typeof track>[]) => pickTrack(tracks)?.id ?? null;

test('the best track is picked', () => {
  assert.equal(pick(), null);
  assert.equal(pick(track('auto', 'en', 'ASR'), track('human', 'en')), 'human');
  assert.equal(pick(track('en', 'en'), track('am', 'am'), track('auto', 'am', 'asr')), 'am', 'the spoken language first');
  assert.equal(pick(track('fr', 'fr'), track('en', 'en-GB'), track('auto', 'am', 'ASR')), 'en', 'then English');
  assert.equal(pick(track('fr', 'fr'), track('auto', 'en', 'ASR')), 'auto', 'a translation is not a transcript');
  assert.equal(pick(track('fr', 'fr')), 'fr');
  assert.equal(pick(track('comments', 'en', 'standard', { audioTrackType: 'commentary' }), track('main', 'en')), 'main');
  assert.equal(pick(track('a', 'en', 'standard', { isDraft: true }), track('b', 'en', 'standard', { status: 'syncing' }),
    track('c', 'en', 'standard', { status: 'failed' }), track('d', 'en', 'forced')), null);
});

test('timings, tags and entities go; the words stay', () => {
  assert.equal(captionsToText('\ufeffWEBVTT\r\n\r\nNOTE not shown\r\n\r\nSTYLE\r\n::cue { color: red }\r\n\r\nintro\r\n00:01.000 --> 00:02.000\r\n<v Ann><i>Profit</i> &amp; loss\r\n\r\n2\r\n01:00:01.000 --> 01:00:02.000 line:0\r\nrose <c.yellow>5&nbsp;%</c>. &#39;Yes&#x27; &amp;lt; 3 &lt; 4\r\n'),
    "Profit & loss rose 5 %. 'Yes' &lt; 3 < 4");
  assert.equal(captionsToText(vtt('[Music]', 'if a < b and c > d')), 'if a < b and c > d');
  assert.equal(captionsToText(vtt('bad &#0; &#x110000; &#xd800; &unknown; end')), 'bad &unknown; end');
  assert.equal(captionsToText(vtt()), '');
  assert.equal(captionsToText('<html>not captions</html>'), '');
});

test('rolling lines are said once, and real repeats are kept', () => {
  assert.equal(captionsToText(vtt(
    ' \nhello<00:00:00.500><c> everyone</c>', 'hello everyone\n ', 'hello everyone\nwelcome<00:00:02.500><c> to</c>', 'welcome to\n ',
    'welcome to\nno', 'no\n ', 'no\nno', 'no\n ', 'no\nthe market')), 'hello everyone welcome to no no the market');
  assert.equal(captionsToText(vtt('the', 'the market', 'the market is', 'the market is open')), 'the market is open', 'growing lines');
  assert.equal(captionsToText(vtt('No.', 'No.', 'I said no.', 'Fine.')), 'No. No. I said no. Fine.');
});

test('speakers start a paragraph, and long text is divided between sentences', () => {
  assert.equal(captionsToText(vtt('&gt;&gt; Good morning.\n&gt;&gt; ANN: Hello.', 'How are you?', '- Fine.\n- 5 - 3 is 2.')),
    'Good morning.\n\nANN: Hello. How are you?\n\nFine. - 5 - 3 is 2.');
  const sentence = 'Dr. Abebe said that the exchange grew by ten percent this year.';
  const text = captionsToText(vtt(...Array(40).fill(0).map((_, i) => `${sentence} ${i}.`)));
  for (const p of text.split('\n\n').slice(0, -1)) assert.ok(p.length >= 450 && p.length < 600 && p.endsWith('.') && !p.endsWith('Dr.'), p);
  const words = Array(1000).fill(0).map((_, i) => `word${i}`);
  const flat = captionsToText(vtt(...words));
  assert.ok(flat.split('\n\n').every((p) => p.length < 920));
  assert.deepEqual(flat.split(/\s+/), words);
});

test('Amharic and other scripts', () => {
  assert.equal(captionsToText(vtt('ሰላም ለሁላችሁ።', 'እንኳን ደህና መጡ፣ 🎉 café')), 'ሰላም ለሁላችሁ። እንኳን ደህና መጡ፣ 🎉 café');
  const long = captionsToText(vtt(...Array(60).fill('ገበያው ዛሬ በአስር በመቶ አድጓል። ዋጋውም ጨምሯል።')));
  assert.ok(long.split('\n\n').length > 1 && long.split('\n\n').every((p) => p.endsWith('።')));
});
