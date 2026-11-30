# BuilderGate zsh integration (FR-BGSTAB-041).
# BuilderGate starts zsh with ZDOTDIR pointing here. Each startup file sources the user's own file
# from their real ZDOTDIR, then points ZDOTDIR back here so zsh reads the next file from this
# directory. .zshrc restores the user's ZDOTDIR for good and adds the hooks with add-zsh-hook, so
# nothing is typed into the terminal and the user's own precmd keeps working.
__bg_integration_dir="${ZDOTDIR}"
ZDOTDIR="${BUILDERGATE_USER_ZDOTDIR:-$HOME}"
[[ -f "${ZDOTDIR}/.zshenv" ]] && source "${ZDOTDIR}/.zshenv"
__bg_user_zdotdir="${ZDOTDIR}"
if [[ -o interactive || -o login ]]; then
  ZDOTDIR="${__bg_integration_dir}"
fi
