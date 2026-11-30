# BuilderGate zsh integration (FR-BGSTAB-041): run the user's .zlogin and leave ZDOTDIR theirs.
ZDOTDIR="${__bg_user_zdotdir}"
[[ -f "${ZDOTDIR}/.zlogin" ]] && source "${ZDOTDIR}/.zlogin"
unset __bg_user_zdotdir __bg_integration_dir
