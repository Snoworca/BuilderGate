# BuilderGate zsh integration (FR-BGSTAB-041): run the user's .zshrc, restore their ZDOTDIR,
# then register BuilderGate's hooks next to theirs.
ZDOTDIR="${__bg_user_zdotdir}"
# The global /etc/zshrc (macOS) ran before this file and set HISTFILE from ZDOTDIR, which was this
# directory. Point history back at the user's directory before their .zshrc runs.
if [[ "${HISTFILE}" == "${__bg_integration_dir}"/* ]]; then
  HISTFILE="${ZDOTDIR}/${HISTFILE:t}"
fi
[[ -f "${ZDOTDIR}/.zshrc" ]] && source "${ZDOTDIR}/.zshrc"
__bg_user_zdotdir="${ZDOTDIR}"

__bg_write_cwd() {
  [[ -n "${BUILDERGATE_CWD_FILE}" ]] && print -rn -- "${PWD}" >| "${BUILDERGATE_CWD_FILE}" 2>/dev/null
  return 0
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd __bg_write_cwd
[[ -f "${__bg_integration_dir:h}/zsh-osc133.zsh" ]] && source "${__bg_integration_dir:h}/zsh-osc133.zsh"

# A login shell still reads .zlogin from ZDOTDIR, so keep pointing here until that has run.
if [[ -o login ]]; then
  ZDOTDIR="${__bg_integration_dir}"
else
  ZDOTDIR="${__bg_user_zdotdir}"
  unset __bg_user_zdotdir __bg_integration_dir
fi
