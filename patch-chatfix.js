// Patch: chat routing fixes — new bots reachable, no more wrong-bot routing, real revisions win
const fs = require('fs');
let s = fs.readFileSync('index.html', 'utf8').replace(/\r\n/g, '\n');
function repOnce(anchor, replacement, label) {
  const count = s.split(anchor).length - 1;
  if (count !== 1) throw new Error('ANCHOR NOT UNIQUE (' + count + '): ' + label);
  s = s.replace(anchor, replacement);
}

// ---------- 1. CMD_ALIASES: add new bots, fix video/deploy collision ----------
repOnce(
  `    const CMD_ALIASES = [
      ['pixel', 'designer'], ['flow', 'uiux'], ['oracle', 'analyst'], ['scribe', 'docs'],
      ['forge', 'dev'], ['sentry', 'tester'], ['deploy', 'video'], ['director', 'boss'], ['shield', 'sec_op'],
      ['ui/ux', 'uiux'], ['designer', 'designer'], ['design', 'designer'],
      ['security', 'sec_op'], ['secop', 'sec_op'], ['developer', 'dev'], ['devin', 'dev'], ['dev', 'dev'],
      ['tester', 'tester'], ['qa', 'tester'], ['analyst', 'analyst'], ['docs', 'docs'],
      ['video', 'video'], ['boss', 'boss'], ['manager', 'boss'],
      ['ux', 'uiux'], ['ui', 'uiux'], ['sec', 'sec_op'], ['ops', 'sec_op'], ['doc', 'docs']
    ];`,
  `    const CMD_ALIASES = [
      ['pixel', 'designer'], ['flow', 'uiux'], ['oracle', 'analyst'], ['scribe', 'docs'],
      ['forge', 'dev'], ['sentry', 'tester'], ['deploy', 'video'], ['director', 'boss'], ['shield', 'sec_op'],
      ['styler', 'styler'], ['style', 'styler'], ['css', 'styler'],
      ['circuit', 'circuit'], ['javascript', 'circuit'], ['js', 'circuit'],
      ['prism', 'prism'], ['reel', 'reel'], ['motion', 'reel'], ['animation', 'reel'],
      ['gitbot', 'gitbot'], ['github', 'gitbot'], ['git', 'gitbot'],
      ['ui/ux', 'uiux'], ['designer', 'designer'], ['design', 'designer'],
      ['security', 'sec_op'], ['secop', 'sec_op'], ['developer', 'dev'], ['devin', 'dev'], ['dev', 'dev'],
      ['tester', 'tester'], ['qa', 'tester'], ['analyst', 'analyst'], ['docs', 'docs'],
      ['video', 'reel'], ['package', 'video'], ['release', 'video'], ['boss', 'boss'], ['manager', 'boss'],
      ['ux', 'uiux'], ['ui', 'uiux'], ['sec', 'sec_op'], ['ops', 'sec_op'], ['doc', 'docs']
    ];`,
  'aliases'
);

// ---------- 2. PERSONA_LINES for the new workers ----------
repOnce(
  '    const PERSONA_LINES = {',
  `    const PERSONA_LINES = {
      styler: ['STYLER online — painting in pure CSS 🖌️', 'Give me the skeleton, I will dress it. Visuals are my whole game.', 'CSS specialist here — colors, spacing, motion, all of it ✨'],
      circuit: ['CIRCUIT online — wiring the interactions ⚙️', 'Logic, state, events — that is my current. Plug me in.', 'JS specialist here — making things actually work when clicked.'],
      prism: ['PRISM here — hired for beauty 💎', 'Master designer on duty. I elevate, I refine, I polish.', 'You hired the best — watch this artifact become premium ✨'],
      reel: ['REEL rolling — motion is my medium 🎥', 'ffmpeg warmed up and ready. Rendering cinematic loops.', 'Video bot here — give me a mood and I will make it move.'],
      gitbot: ['GITBOT online — everything gets versioned 🐙', 'Commits, pushes, repos — your work is safe with me.', 'Version control bot here — nothing ships unbacked-up.'],`,
  'persona lines'
);

// ---------- 3. INTENT_MAP: route intents to the right new bots ----------
repOnce(
  '          [/video|trailer|promo|teaser/, \'video\'],',
  '          [/video|trailer|promo|teaser|animat/, \'reel\'],',
  'intent video'
);
repOnce(
  '          [/design|logo|icon|brand|mockup|wireframe|ui kit/, \'designer\'],',
  `          [/polish|beautif|prett|elevat/, 'prism'],
          [/css|stylesheet|styling/, 'styler'],
          [/github|push|repo|commit/, 'gitbot'],
          [/design|logo|icon|brand|mockup|wireframe|ui kit/, 'designer'],`,
  'intent additions'
);

// ---------- 4. Real revisions win over simulation when a project is revisable ----------
repOnce(
  `      const target = getWorker(workers[0].id);


      if (!target) return;`,
  `      const target = getWorker(workers[0].id);


      if (!target) return;

      // If the message is really an edit request for the live artifact, prefer the
      // real revision pipeline over office simulation — unless it is clearly a
      // movement, break, or small-talk order.
      const isSimOrder = /talk|speak|chat|discuss|ask|go|head|walk|visit|grab|meet|take|break|relax|chill|rest|coffee/.test(text) || !!findPlaceInText(text);
      if (!isSimOrder && looksLikeRevisionRequest(text) && canReviseCurrentProject()) {
        terminalLog('SYSTEM', 'Routing to the real revision pipeline (edit the artifact), not office simulation.', 'info');
        beginServerRevision(raw);
        return;
      }`,
  'revision priority'
);

fs.writeFileSync('index.html', s);
console.log('chat fixes applied');
