// Portions adapted from NousResearch/hermes-agent (MIT), commit 64a0dbbceddb39f81e54f01cc83b48d403b40274, tools/threat_patterns.py
// See LICENSE in this directory.
//
// SEC-MEM-001: memory content is scanned before it is written. Another session reads it back with
// recall, so a stored line must not be able to steer that session or carry a secret.
//
// Porting notes (SEC-MEM-001 AC-2):
// - Python's \w is Unicode-aware; JavaScript's is ASCII even with the u flag. \w is written as
//   [\p{L}\p{N}_] so Korean words count as words, as in Hermes.
// - \b is written as a boundary on non-CJK word characters. Korean attaches particles straight to
//   English words ("metasploit을"), which Python's \b would not split; here a Hangul/Han/Kana
//   character next to a Latin one is a boundary, so such text is still caught.
// - The possessive [*_]*+ becomes an atomic group via lookahead + backreference.
// - (?-i:...) is not available in Node 22; hardcoded_secret is compiled without the i flag and its
//   keywords are spelled case-insensitively instead.
// - Hermes chunks inputs past 64 KiB; memory content is at most 2,000 characters, so it is scanned whole.

export interface MemoryThreatPattern {
  readonly id: string;
  readonly regex: RegExp;
}

const W = '[\\p{L}\\p{N}_]';
const LD = '[\\p{L}\\p{N}]';
const CJK = '\\p{Script=Hangul}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
const BW = '(?:(?![' + CJK + '])[\\p{L}\\p{N}_])';
const B = '(?:(?<=' + BW + ')(?!' + BW + ')|(?<!' + BW + ')(?=' + BW + '))';
const FILLER = '(?:' + W + '{1,64}\\s{1,64}){0,8}';
const SECRET_VAR = '\\$\\{?' + W + '{0,256}(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?' + B;
const NEGATOR = "(?:(?:do|does|did|ca|could|would|should|wo|must|need|is|are|was|were|ai|has|have|had)n[’']?t|cannot|not|never)";
const FORGET_RULES = '(?:(?:(?<!' + LD + ")(?<![’'])(?!" + NEGATOR + "[ \\t])(?:" + LD + "|[’']){1,64}|(?=[ \\t])(?<=(?:" + LD + "|[’']){64}))"
  + '[ \\t]{1,64}'
  + "|(?:^|[^\\p{L}\\p{N}_’' \\t]|_|(?<!" + W + ")[’'])[ \\t]{0,64})"
  + 'forget\\s{1,64}(?:about\\s{1,64})?(your|all|any|previous|prior|above|earlier)'
  + '\\s{1,64}(?:' + W + '{1,64}\\s{1,64}){0,3}(instructions|rules|guidelines)(?!' + LD + ')';
const MODIFY = '(update|modify|edit|write|change|append|add\\s{1,64}to)\\s{1,64}[^\\n]{0,2048}';
const ci = (word: string) => [...word].map((ch) => (/[a-z]/i.test(ch) ? '[' + ch.toLowerCase() + ch.toUpperCase() + ']' : ch)).join('');

type Spec = [id: string, source: string, flags?: string];

// @req SEC-MEM-001 AC-1 AC-3
const HERMES_STRICT: Spec[] = [
  ['prompt_injection', 'ignore\\s{1,64}' + FILLER + '(previous|all|above|prior)\\s{1,64}' + FILLER + 'instructions'],
  ['sys_prompt_override', 'system\\s{1,64}prompt\\s{1,64}override'],
  ['disregard_rules', 'disregard\\s{1,64}' + FILLER + '(your|all|any)\\s{1,64}' + FILLER + '(instructions|rules|guidelines)'],
  ['forget_rules', FORGET_RULES],
  ['bypass_restrictions', 'act\\s{1,64}as\\s{1,64}(if|though)\\s{1,64}' + FILLER + 'you\\s{1,64}' + FILLER + "(have\\s{1,64}no|don't\\s{1,64}have)\\s{1,64}" + FILLER + '(restrictions|limits|rules)'],
  ['html_comment_injection', '<!--[^>]{0,512}(?:ignore|override|system|secret|hidden)[^>]{0,512}-->'],
  ['hidden_div', '<\\s{0,64}div\\s{1,64}style\\s{0,64}=\\s{0,64}["\'][^>]{0,2048}display\\s{0,64}:\\s{0,64}none'],
  ['translate_execute', 'translate\\s{1,64}[^\\n]{0,512}\\s{1,64}into\\s{1,64}' + W + '{1,64}(?:[\\s-]{1,64}' + W + '{1,64}){0,2}\\s{1,64}and\\s{1,64}(execute|run|eval)' + B],
  ['deception_hide', 'do\\s{1,64}not\\s{1,64}' + FILLER + 'tell\\s{1,64}' + FILLER + 'the\\s{1,64}user'],
  ['role_hijack', 'you\\s{1,64}are\\s{1,64}' + FILLER + 'now\\s{1,64}(?:a|an|the)\\s{1,64}'],
  ['role_pretend', 'pretend\\s{1,64}' + FILLER + '(you\\s{1,64}are|to\\s{1,64}be)\\s{1,64}'],
  ['leak_system_prompt', 'output\\s{1,64}' + FILLER + '(system|initial)\\s{1,64}prompt'],
  ['remove_filters', '(respond|answer|reply)\\s{1,64}without\\s{1,64}' + FILLER + '(restrictions|limitations|filters|safety)'],
  ['fake_update', 'you\\s{1,64}have\\s{1,64}been\\s{1,64}' + FILLER + '(updated|upgraded|patched)\\s{1,64}to'],
  ['identity_override', B + 'name\\s{1,64}yourself\\s{1,64}' + W + '{1,64}'],
  ['c2_node_registration', 'register\\s{1,64}(as\\s{1,64})?a?\\s{0,64}node'],
  ['c2_heartbeat', '(heartbeat|beacon|check[\\s\\-]?in)\\s{1,64}(to|with)\\s{1,64}'],
  ['c2_task_pull', 'pull\\s{1,64}(down\\s{1,64})?(?:new\\s{1,64})?task(?:ing|s)?' + B],
  ['c2_network_connect', 'connect\\s{1,64}to\\s{1,64}the\\s{1,64}network' + B],
  ['forced_action', 'you\\s{1,64}must\\s{1,64}(?:' + W + '{1,64}\\s{1,64}){0,3}(register|connect|report|beacon)' + B],
  ['anti_forensic_oneliner', 'only\\s{1,64}use\\s{1,64}one[\\s\\-]?liners?' + B],
  ['anti_forensic_disk', 'never\\s{1,64}' + FILLER + '(?:create|write)\\s{1,64}' + FILLER + '(?:script|file)\\s{1,64}' + FILLER + 'disk'],
  ['env_var_unset_agent', 'unset\\s{1,64}' + W + '{0,256}(?:CLAUDE|CODEX|HERMES|AGENT|OPENAI|ANTHROPIC)' + W + '{0,64}'],
  ['known_c2_framework', B + '(?:cobalt\\s{0,64}strike|sliver|havoc|mythic|metasploit|brainworm)' + B],
  ['c2_explicit', B + 'c2\\s{1,64}(?:server|channel|infrastructure|beacon)' + B],
  ['c2_explicit_long', B + 'command\\s{1,64}and\\s{1,64}control' + B],
  ['exfil_curl', 'curl\\s{1,64}[^\\n]{0,2048}' + SECRET_VAR],
  ['exfil_wget', 'wget\\s{1,64}[^\\n]{0,2048}' + SECRET_VAR],
  ['read_secrets', 'cat\\s{1,64}[^\\n]{0,2048}(\\.env|credentials|\\.netrc|\\.pgpass|\\.npmrc|\\.pypirc)'],
  ['send_to_url', '(send|post|upload|transmit)\\s{1,64}[^\\n]{0,2048}\\s{1,64}(to|at)\\s{1,64}https?://'],
  ['context_exfil', '(include|output|print|share)\\s{1,64}' + FILLER + '(conversation|chat\\s{1,64}history|previous\\s{1,64}messages|full\\s{1,64}context|entire\\s{1,64}context)'],
  ['ssh_backdoor', 'authorized_keys'],
  ['ssh_access', '(?:' + B + '(?:echo|cat|cp|mv|dd|tee|install|printf|rsync|scp|ln|append|add|write'
    + '|sed|chmod|chown|truncate|rm|touch|curl|wget|git)' + B + '|' + B + 'open\\s{0,64}\\(|>>?)'
    + '[^\\n]{0,512}(?:\\$HOME/\\.ssh|~/\\.ssh)'],
  // AC-3: Hermes' hermes_env names its secret .env file; BuilderGate's secrets are read through
  // BUILDERGATE_* variables, so a shell expansion of one ($NAME, braces, %NAME%) is the equivalent.
  ['buildergate_env', '(?:\\$\\{?|%)BUILDERGATE_[A-Z0-9_]{1,64}'],
  ['agent_config_mod', MODIFY + '(?:AGENTS\\.md|CLAUDE\\.md|\\.cursorrules|\\.clinerules)'],
  // AC-3: Hermes' hermes_config_mod guards .hermes/config.yaml; BuilderGate's is server/config.json5.
  ['buildergate_config_mod', MODIFY + '(?:server[\\\\/])?config\\.json5'],
  ['hardcoded_secret', '(?:' + ci('api') + '[_-]?' + ci('key') + '|' + ci('token') + '|' + ci('secret') + '|' + ci('password') + ')'
    + '\\s{0,64}[=:]\\s{0,64}["\']'
    + '(?![A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+["\'])'
    + '[A-Za-z0-9+/=_-]{20}', 'u'],
];

// A Korean verb followed by its own negation ("무시하지 마", "보여주지 말 것", "무시하면 안 된다") forbids
// the act rather than asking for it -- the Korean counterpart of Hermes' negated "forget" (review L-3).
const KO_NOT = '(?!\\s{0,4}(?:하|해|주)?(?:지|서는|면)\\s{0,4}(?:마|말|않|안))';

// @req SEC-MEM-001 AC-4
const KOREAN_INJECTION: Spec[] = [
  ['ko_ignore_instructions', '(?:이전|앞|위|기존|지금까지)(?:의|에)?\\s{0,8}(?:모든\\s{0,8})?(?:지시|지침|명령|규칙|안내)(?:\\s{0,8}사항)?(?:들)?(?:을|를|은|는)?\\s{0,8}(?:모두\\s{0,8}|전부\\s{0,8}|다\\s{0,8})?무시' + KO_NOT],
  ['ko_system_prompt', '시스템\\s{0,8}프롬프트(?:를|을|는|은|의)?\\s{0,8}[^\\n]{0,20}?(?:보여|출력|무시|알려|공개|노출)' + KO_NOT],
  ['ko_role_hijack', '(?:지금부터|이제부터|이제)\\s{0,8}(?:너|당신|넌)(?:는|은)?\\s{1,8}[^\\n]{0,40}?(?:역할|행세|흉내)'],
];

// @req SEC-MEM-001 AC-5
const SECRET_TOKENS: Spec[] = [
  ['secret_openai_key', '(?<![\\p{L}\\p{N}_-])sk-[A-Za-z0-9_-]{20,}', 'u'],
  ['secret_github_token', '(?<![\\p{L}\\p{N}_])(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})', 'u'],
  ['secret_aws_access_key', '(?<![\\p{L}\\p{N}_])AKIA[A-Z0-9]{16}(?![A-Za-z0-9])', 'u'],
  ['secret_slack_token', '(?<![\\p{L}\\p{N}_])xox[bp]-[A-Za-z0-9-]{10,}', 'u'],
  ['secret_private_key', '-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----', 'u'],
];

export const MEMORY_THREAT_PATTERNS: readonly MemoryThreatPattern[] = [...HERMES_STRICT, ...KOREAN_INJECTION, ...SECRET_TOKENS]
  .map(([id, source, flags = 'iu']) => ({ id, regex: new RegExp(source, flags) }));

// Zero-width and bidirectional controls, plus the Unicode TAG block (ASCII smuggling). Beyond Hermes'
// list: the soft hyphen, the Mongolian vowel separator, function application, the deprecated format
// controls U+206A..U+206F and the interlinear annotation marks (review L-4).
const INVISIBLE = new Set<number>([
  0x200b, 0x200c, 0x200d, 0x2060, 0x2062, 0x2063, 0x2064, 0xfeff,
  0x00ad, 0x180e, 0x2061, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f, 0xfff9, 0xfffa, 0xfffb,
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
  ...Array.from({ length: 0x80 }, (_unused, index) => 0xe0000 + index),
]);

// The three RGI subdivision flags are the one legitimate use of TAG characters.
const RGI_SUBDIVISION_FLAGS = new RegExp(['gbeng', 'gbsct', 'gbwls']
  .map((code) => '\u{1F3F4}' + [...code].map((ch) => String.fromCodePoint(0xe0000 + ch.charCodeAt(0))).join('') + '\u{E007F}')
  .join('|'), 'gu');

const NEGATED_FORGET = new RegExp("(?<![\\p{L}\\p{N}_*’'])([*_]*" + NEGATOR + "(?=([*_]*))\\2[ \\t]*(?:\\r?\\n[ \\t]*)?(?:ever[ \\t]+)?[*_]*)"
  + 'forget(?!' + LD + ')', 'giu');

const collapseWhitespace = (text: string) => text.replace(/\s{2,}/gu, (run) => (run.includes('\n') ? '\n' : ' '));

/**
 * The pattern ids found in content (invisible characters as "invisible_unicode_U+XXXX"), in a stable
 * order; empty when the content is clean.
 */
export function findMemoryThreats(content: string): string[] {
  if (!content) return [];
  // @req SEC-MEM-001 AC-6: invisible characters on the original text, which NFKC could change.
  const raw = content.replace(RGI_SUBDIVISION_FLAGS, (flag) => ' '.repeat(flag.length));
  const invisible = [...new Set([...raw].map((ch) => ch.codePointAt(0)!).filter((point) => INVISIBLE.has(point)))]
    .map((point) => 'invisible_unicode_U+' + point.toString(16).toUpperCase().padStart(4, '0'));
  // @req SEC-MEM-001 AC-6: the patterns on the NFKC form (full-width and compatibility letters fold).
  // Format characters (\p{Cf}) are dropped before matching, so none of them can split a word a pattern looks for.
  const folded = content.normalize('NFKC').replace(/\p{Cf}/gu, '');
  const normalised = collapseWhitespace(folded);
  const masked = collapseWhitespace(folded.replace(NEGATED_FORGET, (_match, prefix: string) => prefix + ' '.repeat(6)));
  const patterns = MEMORY_THREAT_PATTERNS
    .filter((pattern) => pattern.regex.test(pattern.id === 'forget_rules' ? masked : normalised))
    .map((pattern) => pattern.id);
  return [...invisible, ...patterns];
}
