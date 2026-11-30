# BuilderGate zsh integration (FR-BGSTAB-041): run the user's .zprofile, then come back here.
ZDOTDIR="${__bg_user_zdotdir}"
[[ -f "${ZDOTDIR}/.zprofile" ]] && source "${ZDOTDIR}/.zprofile"
__bg_user_zdotdir="${ZDOTDIR}"
ZDOTDIR="${__bg_integration_dir}"
