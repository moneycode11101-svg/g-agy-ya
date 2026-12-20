import fs from 'node:fs';
import path from 'node:path';

export const TIER_RANK = Object.freeze({ read: 0, write: 1, exec: 2 });

export const CRITICAL_BASH_PATTERNS = [
  /\brm\b(?=[^;&|\n]*\s(?:-\w*[rR]|--recursive))[^;&|\n]*\s(?:\/+\*?|~|\$HOME|\/etc)(?=\/|\s|[;&|)]|$)/,
  /--no-preserve-root|\bsudo\b[^;&|\n]*\brm\b/,
  /\bch(?:mod|own)\b[^;&|\n]*\s(?:-\w*R|--recursive)[^;&|\n]*\s\/+(?=\s|[;&|*]|$)/,
  /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&/,
  /\bdd\b[^;&|\n]*\bof=\/dev\/|\b(?:mkfs|cryptsetup)\b|\bshred\b[^;&|\n]*\/dev\//,
  /(?:>|\btee\b(?:\s+-\S+)*)\s*\/etc\/(?:passwd|shadow|sudoers)\b/,
  /\b(?:curl|wget)\b[^;\n]*\|\s*(?:sudo\s+)?(?:\/\S*\/)?(?:ba|z|da|k)?sh\b/,
  /\b(?:ba|z|da|k)?sh\s+<\(\s*(?:curl|wget)\b|\beval\s+\$\(\s*(?:curl|wget)\b/,
  /\bkill\s+-(?:9|KILL)\s+1\b|\b(?:shutdown|reboot|halt)\b/,
  /\b(?:nc|ncat|netcat)\b[^;&|\n]*\s-\w*[ec]/,
];

export function applyPatchShellInput(command) {
  return /^\s*apply_patch(?:\s|$)/.test(command)
    ? 'apply_patch is not installed in bash; use the edit tool directly' : null;
}

const wrappers = new Set(['env', 'sudo', 'timeout', 'nice', 'nohup', 'command', 'time', 'exec']);
const takesValue = {
  sudo: /^(-[ugphCT]|--user|--group)$/,
  env: /^(-[uC]|--unset|--chdir)$/,
  timeout: /^(-[ks]|--signal|--kill-after)$/,
  nice: /^(-n|--adjustment)$/,
};

export function hasReinterpretableExecutionArg(command) {
  if (/[\\|><`;&\r\n()]|\$[\w{(@*#?$!\-]/.test(command)) return true;
  const words = command.replace(/['"\\]/g, '').trim().split(/\s+/);
  let i = 0;
  for (let depth = 0; ; depth++) {
    while (/^\w+=/.test(words[i])) i++;
    const bin = words[i++]?.split('/').pop();
    if (!bin) return true;
    if (wrappers.has(bin)) {
      if (depth >= 8) return true;
      while (words[i]?.startsWith('-')) {
        const flag = words[i++];
        if (flag === '--') break;
        if (bin === 'env' && /^(-S|--split-string)/.test(flag)) return true;
        if (takesValue[bin]?.test(flag)) i++;
      }
      if (bin === 'timeout') i++;
      continue;
    }
    const args = words.slice(i);
    if (['eval', 'xargs', 'source', '.'].includes(bin)) return true;
    if (/^(?:(?:ba|da|z|k)?sh|python[\d.]*)$/.test(bin)) return args.some(s => /^-[a-zA-Z]*c/.test(s));
    if (/^(node(js)?|bun)$/.test(bin)) return args.some(s => /^(-[epr]|--(eval|print|require|import|loader))/.test(s));
    if (bin === 'find') return args.some(s => /^-(exec|ok)/.test(s));
    if (bin === 'tar') return args.some(s => /^--(to-command|checkpoint-action)/.test(s));
    if (bin === 'rg') return args.some(s => /^--pre(?:=|$)/.test(s));
    if (bin === 'git') return args.some(s => /^(-c|--(?:upload-pack|config-env|ext-diff|textconv|output))/.test(s) ||
      (args.includes('rebase') && /^(-x|--exec)/.test(s)));
    return false;
  }
}

const dangerous = /\b(?:rm|sudo|dd|mkfs|shred|chmod|chown|curl|wget|eval|nc|kill|shutdown|reboot|halt)\b|\/etc\/(?:passwd|shadow|sudoers)\b|\/dev\/(?!null(?:\s|[;&|)]|$))/i;

// Only accept complete literal tokens. In particular, never split a quoted path
// on spaces or treat an option's attached filename as an ordinary flag.
const readFlags = {
  ls: /^-[alhAdirtS1]+$/,
  cat: /^-[benstvET]+$/,
  head: /^-(?:[nc]\d*|\d+|[qv])$/,
  tail: /^-(?:[nc]\d*|\d+|[qv])$/,
  wc: /^-[clmwL]+$/,
  rg: /^(?:-[niwslvFHhUcSo]+|--(?:files|hidden|line-number|fixed-strings))$/,
  grep: /^(?:-[niwslvFHhEcbo]+|--(?:line-number|fixed-strings))$/,
};

function gitRoot(base) {
  let dir = fs.realpathSync(base);
  if (!fs.statSync(dir).isDirectory()) return null;
  while (true) {
    const marker = fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false });
    if (marker) return marker.isFile() || marker.isDirectory() ? dir : null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readOnly(command, roots, containedFn) {
  if (hasReinterpretableExecutionArg(command)) return false;
  const parts = command.trim().match(/'[^']*'|"[^"]*"|[^ \t'"]+/g);
  if (!parts || parts.join(' ') !== command.trim().replace(/[ \t]+/g, ' ')) return false;
  const [bin, ...args] = parts.map(part => /^['"]/.test(part) ? part.slice(1, -1) : part);
  if ([bin, ...args].some(arg => !arg || /[^\w .,:@%+=/-]/.test(arg) || /(^|\/)\.\.(\/|$)/.test(arg))) return false;
  const inside = arg => {
    try { return !!containedFn?.(roots, arg); } catch { return false; }
  };
  if (bin === 'pwd') return !args.length;
  if (bin === 'git') {
    let base = roots?.[0];
    if (!base) return false;
    let redirected = false;
    if (args[0]?.startsWith('-C')) {
      const dir = args.shift().slice(2) || args.shift();
      if (!dir || !inside(dir)) return false;
      base = path.resolve(base, dir);
      redirected = true;
    }
    try {
      const root = gitRoot(base);
      if (!root || !inside(root)) return false;
    } catch { return false; }
    const sub = args.shift();
    if (sub === 'branch') return args.every(a => /^(-[arv]+|--(?:list|all|show-current|remotes))$/.test(a));
    if (!/^(status|diff|log|show|rev-parse)$/.test(sub)) return false;
    // Unknown flags can invoke helpers, consume files or write output. With
    // -C, relative path operands would have a different resolution base.
    return args.every(arg => arg.startsWith('-')
      ? /^(?:--|-[sbp]|-\d+|-n\d*|--(?:short|branch|porcelain|stat|name-only|name-status|cached|staged|oneline|graph|all|decorate|show-toplevel|abbrev-ref|verify|quiet|no-color|no-patch|no-ext-diff|no-textconv))$/.test(arg)
      : !redirected && !arg.includes(':') && inside(arg));
  }
  if (!Object.hasOwn(readFlags, bin)) return false;
  let operandsOnly = false;
  for (const arg of args) {
    if (!operandsOnly && arg === '--') operandsOnly = true;
    else if (!operandsOnly && arg.startsWith('-')) {
      if (!readFlags[bin].test(arg)) return false;
    } else if (!inside(arg)) return false;
  }
  return true;
}

export function evaluatePiToolPolicy({ roots, mode, name, input = {}, sessionGrants, containedFn }) {
  const decision = (action, tier, override = false) => ({
    action, tier, override,
    optionIds: action !== 'ask' ? [] : override ? ['once', 'deny'] : ['once', 'session', 'deny'],
  });
  const read = ok => decision(ok ? 'allow' : 'deny', 'read');
  if (name === 'get_metadata' || name === 'video_view') {
    if (name === 'video_view' && !input.path && /^video-[a-f0-9-]{36}$/.test(input.source_ref)) return read(true);
    return read(!input.source_ref && input.path && containedFn(roots.slice(0, 1), input.path));
  }
  const media = ['media', 'video_read', 'audio_read'].includes(name);
  if (media || ['read', 'ls', 'grep', 'find'].includes(name)) {
    return read(containedFn(media ? roots.slice(0, 1) : roots, input.path ?? '.', ['grep', 'find'].includes(name)));
  }
  const tier = name === 'bash' ? 'exec' : 'write';
  if (!['auto', 'turbo', 'accept-edits'].includes(mode)) return decision('deny', tier);
  if (name === 'bash') {
    if (typeof input.command !== 'string') return decision('ask', tier, true);
    const command = input.command.replace(/\\\r?\n/g, '');
    if (applyPatchShellInput(command)) return decision('deny', tier);
    const plain = command.replace(/['"\\]/g, '');
    if (CRITICAL_BASH_PATTERNS.some(pattern => pattern.test(plain)) ||
        ((command !== input.command || hasReinterpretableExecutionArg(command)) &&
          (dangerous.test(command) || dangerous.test(plain)))) {
      return decision('ask', tier, true);
    }
    if (mode === 'turbo' || readOnly(command, roots, containedFn)) return decision('allow', tier);
  } else {
    if (!['edit', 'write'].includes(name) || !containedFn(roots, input.path)) return decision('deny', tier);
    if (mode !== 'auto') return decision('allow', tier);
  }
  return decision(sessionGrants?.has(name + '\0' + tier) ? 'allow' : 'ask', tier);
}
