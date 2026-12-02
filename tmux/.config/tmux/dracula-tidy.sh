#!/bin/sh
# Tidy the dracula/tmux status-right and add a git branch segment.
#
# The plugin pads every widget as " <script> " and adds one more space before
# the next separator, so segments get a double gap and the line ends in three
# spaces. Its CPU value carries a trailing pad, its RAM value reads
# "20GB/32 GB", and the battery emoji already draws with room to its right.
# Its own git widget shows status markers and leaves an empty pill outside a
# repo (its hide-when-empty option breaks the line), so the branch is added
# to status-left here instead, after the session name.
#
#   dracula-tidy.sh        rewrite status-right (run from .tmux.conf after tpm)
#   dracula-tidy.sh cpu    "<icon>  16%": percent right-aligned, stable width
#   dracula-tidy.sh ram    "<icon> 20GB/32GB"
#   dracula-tidy.sh bat    battery without the space after its emoji
#   dracula-tidy.sh git D  "<branch icon> master" for directory D, else empty
#
# The widgets call back into this script because status-right goes through
# strftime, so printf formats cannot be written inline there.

scripts="$HOME/.tmux/plugins/tmux/scripts"
self="$HOME/.config/tmux/dracula-tidy.sh"

case "$1" in
cpu)
	"$scripts/cpu_info.sh" | awk '{ printf "%s %4s", $1, $2 }'
	exit
	;;
ram)
	"$scripts/ram_info.sh" | sed 's/ GB/GB/'
	exit
	;;
bat)
	"$scripts/battery.sh" | sed 's/^\([^ ]*\) /\1/'
	exit
	;;
git)
	branch=$(git -C "$2" branch --show-current 2>/dev/null)
	[ -n "$branch" ] && printf '\356\234\245 %s' "$branch"
	exit 0
	;;
esac

right=$(tmux show -gv status-right)

# Nothing to do until the plugin has rendered, or if this already ran.
case "$right" in
*"$scripts/cpu_info.sh)"*) ;;
*) exit 0 ;;
esac

right=$(printf '%s' "$right" |
	sed -e "s|#($scripts/cpu_info.sh)|#($self cpu)|g" \
		-e "s|#($scripts/ram_info.sh)|#($self ram)|g" \
		-e "s|#($scripts/battery.sh)|#($self bat)|g" \
		-e 's/  #\[/ #[/g' \
		-e 's/ *$/ /')
tmux set -g status-right "$right"

# Branch after the session pill, as pink text on the bar (see @dracula-colors).
# Hidden outside a repo. Commas inside the conditional are escaped as "#,".
bar_bg=$(tmux show -gv status-style | sed -n 's/.*bg=\([^,]*\).*/\1/p')
branch="#($self git '#{pane_current_path}')"
tmux set -ga status-left "#{?#{!=:$branch,},#[fg=#f5c2e7#,bg=$bar_bg] $branch ,}"
