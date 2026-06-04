# Change Log

All notable changes to the "Stock Tracker" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

## [0.1.4]

- Added in-panel position editor with shares and average cost inputs.
- Added per-symbol position persistence and synchronized it across live panel/watchlist flows.
- Added group decision HTML report with $10,000 simulation and operation summary.
- Updated report simulation to account for existing holdings and model add-share limits.
- Added watchlist row position display (shares and avg cost) next to each symbol.

## [0.1.3]

- Added watchlist grouping workflow improvements in the live panel.
- Added in-panel symbol ordering controls and group action menu.
- Fixed UI text encoding issues and unified Chinese terminology for decision labels.
- Polished sidebar layout for better readability on narrow panel widths.

## [0.1.2]

- Added watchlist group support, including create/switch/rename/delete flows.
- Added in-panel watchlist symbol reorder controls (move up/down).
- Added symbol search command and integrated it with the live panel.
- Improved empty-group behavior and watchlist state persistence.

## [0.1.1]

- Improved live panel with richer watchlist workflow and bilingual (Chinese/English) UI toggle.
- Enhanced decision summary to show concise one-line buy/hold/sell conclusion.

- Renamed extension identity to Stock Tracker.
- Renamed command IDs from googleStock.* to stockTracker.*.
- Renamed configuration keys from googleStock.* to stockTracker.*.