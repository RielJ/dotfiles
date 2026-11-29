# Catppuccin Mocha status line, styled like the SketchyBar islands: one
# rounded island for the session and windows on the left, one for the git
# branch, date and time on the right, on a transparent bar. Active window in
# mauve, the rest dimmed. Island color #292a3e sits between Mocha base and
# surface0 so it stands out from the translucent terminal background. Palette: https://catppuccin.com/palette.
# Sourced last from .tmux.conf. Generated glyphs are Nerd Font private-use
# code points; edit with care (some tools strip them).

set -g mode-style "fg=#cdd6f4,bg=#313244"
set -g message-style "fg=#cba6f7,bg=#292a3e"
set -g message-command-style "fg=#cba6f7,bg=#292a3e"

set -g pane-border-style "fg=#313244,bg=default"
set -g pane-active-border-style "fg=#cba6f7,bg=default"

set -g status-style "fg=#a6adc8,bg=default"
set -g status-left-length 40
set -g status-right-length 100

# Left island opens with the session name. Peach while the prefix is held.
set -g status-left "#[fg=#292a3e,bg=default]#[bg=#292a3e]#{?client_prefix,#[fg=#fab387],#[fg=#cba6f7]}#[bold] #S #[nobold]"

# Windows continue the island; the last one closes it.
setw -g window-status-separator ""
setw -g window-status-format "#[fg=#6c7086,bg=#292a3e] #I #W#{?window_zoomed_flag, 󰊓,} #{?loop_last_flag,#[fg=#292a3e#,bg=default],}"
setw -g window-status-current-format "#[fg=#cba6f7,bg=#292a3e,bold] #I #W#{?window_zoomed_flag, 󰊓,} #[nobold]#{?loop_last_flag,#[fg=#292a3e#,bg=default],}"
setw -g window-status-activity-style "fg=#f9e2af,bg=#292a3e"
setw -g window-status-bell-style "fg=#f38ba8,bg=#292a3e"

# Right island: git branch of the active pane (hidden outside a repo), date, time.
set -g status-right "#[fg=#292a3e,bg=default]#[bg=#292a3e]#{?#{!=:#(git -C '#{pane_current_path}' branch --show-current 2>/dev/null),},#[fg=#cba6f7]  #(git -C '#{pane_current_path}' branch --show-current 2>/dev/null)  ,}#[fg=#a6adc8] %a %d %b  #[fg=#cdd6f4#,bold]%H:%M #[nobold,fg=#292a3e,bg=default]"
