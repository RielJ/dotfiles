return {
  {
    "catppuccin/nvim",
    name = "catppuccin",
    priority = 1000,
    -- The config below calls require("colorizer").setup(), so colorizer has to
    -- come with it rather than load on its own trigger.
    dependencies = { "catgoose/nvim-colorizer.lua" },
    config = function()
      -- Catppuccin Mocha, shared with kitty, tmux, lazygit, SketchyBar, borders and pi.
      require("catppuccin").setup({
        flavour = "mocha",
        -- Keep kitty's background_opacity showing through.
        transparent_background = true,
        float = { transparent = true },
        term_colors = true,
        auto_integrations = true,
        custom_highlights = function(c)
          return {
            -- Unused code (diagnostics tagged "unnecessary") must stay readable
            -- under the LspReference*/Visual backgrounds.
            DiagnosticUnnecessary = { fg = c.overlay1, style = { "italic" } },
          }
        end,
      })

      vim.opt.termguicolors = true

      require("colorizer").setup({
        user_default_options = {
          tailwind = true,
          oklch_fn = true,
          css_fn = true,
        },
      })

      local ok = pcall(vim.cmd.colorscheme, "catppuccin-mocha")
      if not ok then
        vim.notify("colorscheme catppuccin-mocha not found!")
      end
    end,
  },
  { "catgoose/nvim-colorizer.lua", lazy = true },
}
