# Catppuccin Mocha status line, styled like the SketchyBar islands:
# rounded pills on a transparent background, mauve accent.
# Palette: https://catppuccin.com/palette. Sourced last from .tmux.conf.

set -g mode-style "fg=#cdd6f4,bg=#45475a"
set -g message-style "fg=#cba6f7,bg=#313244"
set -g message-command-style "fg=#cba6f7,bg=#313244"

set -g pane-border-style "fg=#313244,bg=default"
set -g pane-active-border-style "fg=#cba6f7,bg=default"

set -g status-style "fg=#a6adc8,bg=default"
set -g status-left-length 40
set -g status-right-length 80

# Session pill. Turns peach while the prefix key is held.
set -g status-left "#{?client_prefix,#[fg=#fab387],#[fg=#cba6f7]}#[bg=default]#{?client_prefix,#[bg=#fab387],#[bg=#cba6f7]}#[fg=#11111b,bold] #S #[nobold]#{?client_prefix,#[fg=#fab387],#[fg=#cba6f7]}#[bg=default] "

setw -g window-status-separator " "
setw -g window-status-format "#[fg=#6c7086] #I #W#{?window_zoomed_flag, 󰊓,} "
setw -g window-status-current-format "#[fg=#313244,bg=default]#[fg=#cba6f7,bg=#313244,bold]#I #[fg=#cdd6f4]#W#{?window_zoomed_flag, 󰊓,}#[fg=#313244,bg=default,nobold]"
setw -g window-status-activity-style "fg=#f9e2af,bg=default"
setw -g window-status-bell-style "fg=#f38ba8,bg=default"

set -g status-right "#[fg=#313244,bg=default]#[fg=#a6adc8,bg=#313244] %a %d %b #[fg=#cba6f7,bg=#313244]#[fg=#11111b,bg=#cba6f7,bold] %H:%M #[fg=#cba6f7,bg=default,nobold]"
