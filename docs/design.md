# Interface design rules

This reference states how the Postroom interface looks and behaves. Each rule comes from a law at [Laws of UX](https://lawsofux.com/) and names the tokens and components that carry it out. Apply these rules to each interface change, on phone and desktop, in light and dark.

## Principles

1. Postroom is a calm tool for daily work. Mail, events and people are the content. The interface frames them and then steps back.
2. A person must see what belongs together, what they can do next and what just happened.
3. Familiar patterns win over new ones. Mail works like other mail clients, and settings work like phone settings.
4. Finish the experience. The last moment of a task and the empty state are part of the design.

## Structure and grouping

These rules come from the laws of common region, proximity, similarity, uniform connectedness, chunking and Prägnanz.

| Rule                                                                                 | How                                                                                                  |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| One item is one region. A mail, a bundle, an event or a contact has its own surface. | Cards in a list use `--row-card` and `--row-card-shadow` on the list background `--ui-bg`.           |
| One group of settings or fields is one region.                                       | `SettingsGroup` with `SettingsRow`. Rows in a group are divided by `--line`, not by gaps.            |
| Space inside a group is smaller than space between groups.                           | Inside: 4–8 px. Between items: 6–8 px. Between groups: 16–24 px.                                     |
| Items with the same role look the same everywhere.                                   | One tag chip, one avatar (`PersonAvatar`), one stat tile (`StatTile`), one dialog (`PostroomModal`). |
| Links and actions look different from text.                                          | Actions are buttons or accent-colored links. Plain text is never clickable alone.                    |
| Use no more than two levels of nesting.                                              | Do not put a card in a card in a card. Inside a card, divide with lines.                             |
| Prefer simple shapes.                                                                | One corner style from `corner-shape`, the radius tokens below, and no decorative borders.            |

## Hierarchy and emphasis

These rules come from the Von Restorff effect, selective attention, the serial position effect and the aesthetic-usability effect.

| Rule                                                                                     | How                                                                                              |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| One primary action in each view. It is the only filled accent button.                    | Compose, Send, Save, Create. Other actions use `variant="ghost"`, `link` or `soft`.              |
| Unread, today and the selected item are the only highlighted states in a list.           | Unread: weight and `--unread` dot. Today: accent. Selected: `--selected` with `--selected-ring`. |
| Color never carries meaning alone.                                                       | Add an icon, a label or weight. Tags carry an icon and a name.                                   |
| Put key actions at the start or the end of a bar. Put rare actions in the overflow menu. | Primary on the right, back or close on the left, the rest in `MailActions` overflow.             |
| Headings in a list are quiet.                                                            | Section labels: 11–12 px, uppercase, `--muted`. Do not use uppercase anywhere else.              |
| Decoration supports content and never competes with it.                                  | The aurora glow stays behind panes. No glow on rows or controls.                                 |

## Choice and complexity

These rules come from Hick's law, choice overload, cognitive load, Miller's law, Occam's razor and Tesler's law.

| Rule                                                          | How                                                                                |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Show the common choice first and keep the rest one step away. | A good default, then an overflow menu or an "Advanced" disclosure.                 |
| Keep a toolbar to five visible actions or fewer on a phone.   | Move the others to the overflow menu.                                              |
| Split long settings pages into groups of three to seven rows. | Each `SettingsGroup` has a title.                                                  |
| Postroom carries the complexity, not the user.                | Detect servers, fill defaults, suggest tags, remember the last choice.             |
| Remove each element that does not help the task.              | Before adding a label, a hint or a badge, check whether the view works without it. |
| Explain a setting in one sentence at the setting.             | The `SettingsRow` description. Long explanations go to `docs/`.                    |

## Familiar patterns

These rules come from Jakob's law, mental models and the paradox of the active user.

| Rule                                                   | How                                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Mail gestures and shortcuts match common mail clients. | Swipe left to archive, long press to select, pull to refresh, `j`/`k`, `e`, `#`. |
| Phone navigation follows the platform.                 | A back link at the top left, menus as grouped lists, sheets from the bottom.     |
| Teach in context, not up front.                        | Empty states and tooltips explain the next step. There is no tour.               |

## Touch and pointer

These rules come from Fitts's law.

| Rule                                           | How                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------- |
| A touch target is at least 44 × 44 px.         | `--touch-target`. An icon can be smaller if its hit area is not.             |
| Leave at least 8 px between touch targets.     | Do not pack icon buttons edge to edge on a phone.                            |
| Put frequent phone actions within thumb reach. | Bottom action bars, the compose button bottom right, sheets from the bottom. |
| Make the whole row the target.                 | A row opens on a tap anywhere. Checkboxes and menus stop the event.          |

## Speed and feedback

These rules come from the Doherty threshold, flow, the goal-gradient effect and the Zeigarnik effect.

| Rule                                                           | How                                                                                                 |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Respond within 100 ms and finish visible change within 400 ms. | Update the view first, then call the server. Undo instead of confirm.                               |
| Show progress for work longer than 1 s.                        | A progress bar for known size, a spinner for unknown, with the count when there is one.             |
| A page renders in its final layout on the server.              | No content loaded in `onMounted`. Skeletons have the shape of the real content.                     |
| Each action gives feedback where it happened.                  | The row moves away, the switch flips, the button shows its result. Toasts only for undo and errors. |
| Show unfinished work.                                          | Drafts, the outbox, queued indexing and "Needs review" show their count.                            |

## Motion

| Rule                                                            | How                                                                                                                                                |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Motion explains a change of place or state. It never decorates. | Sheets slide in from their edge, rows slide out the way they were swiped.                                                                          |
| Use three durations.                                            | `--duration-fast` (120 ms) for hover and press, `--duration-base` (200 ms) for a change of state, `--duration-slow` (300 ms) for sheets and pages. |
| Ease out on entry and ease in on exit.                          | `--ease-out` and `--ease-in`. Only pull to refresh uses `--ease-spring`. Looping spinners keep their own timing.                                   |
| Respect `prefers-reduced-motion`.                               | Replace slides with fades, and remove parallax and spring effects.                                                                                 |

## Tolerance and errors

These rules come from Postel's law and the peak-end rule.

| Rule                                                                   | How                                                                           |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Accept input in any common form and normalize it.                      | Dates, phone numbers, server addresses, pasted addresses with names.          |
| An error says what happened and what to do, in place.                  | Under the field or in the row. Not only in a toast.                           |
| Destructive actions can be undone. Confirm only what cannot be undone. | Archive and delete use undo. Removing an account or a user asks first.        |
| The end of a task is a good moment.                                    | Inbox zero, a sent mail and a finished import get a short, calm confirmation. |
| An empty state names the reason and the next step.                     | One icon, one sentence, one action.                                           |

## Defaults

| Token or value                                          | Use                                                                                          |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Spacing                                                 | Even pixel values: 2, 4, 6, 8, 10, 12, 16, 20, 24, 32 px. Use 1 px only to align a hairline. |
| `--text-tiny`                                           | 10 px. Dense calendar grids and counters only.                                               |
| `--text-label`                                          | 11 px. Section labels and badges.                                                            |
| `--text-meta`                                           | 12 px. Times, counts, previews.                                                              |
| `--text-small`                                          | 13 px. Secondary text and descriptions.                                                      |
| `--text-body`                                           | 14 px. Body text and controls.                                                               |
| `--text-lead`                                           | 15 px. Emphasized lines and phone menu items.                                                |
| `--text-heading`                                        | 16 px. Card and dialog headings, and phone inputs (iOS zooms into smaller inputs).           |
| `--text-title`                                          | 18 px. Pane titles and message subjects.                                                     |
| `--text-page`                                           | 22 px. Phone page titles.                                                                    |
| `--text-hero`                                           | 24 px. Large numbers and hero titles.                                                        |
| `--text-display`                                        | 32 px. Sign-in and contact names.                                                            |
| `--reading-size`                                        | The reading size from **Settings → Appearance**. Mail and long text use it.                  |
| `--duration-fast`, `--duration-base`, `--duration-slow` | 120, 200 and 300 ms.                                                                         |
| `--ease-out`, `--ease-in`, `--ease-spring`              | Entry, exit and the pull to refresh spring.                                                  |
| `--radius-control`                                      | 8 px. Buttons, inputs, chips.                                                                |
| `--radius-row`                                          | 10 px. A highlighted row in a plain list.                                                    |
| `--radius-card`                                         | 14 px. Cards, setting groups, row cards.                                                     |
| `--radius-dialog`                                       | 18 px. Dialogs and sheets.                                                                   |
| `--card-solid`                                          | Pane and group surface.                                                                      |
| `--row-card`, `--row-card-shadow`                       | A single item card on a list background.                                                     |
| `--ui-bg`                                               | The page and list background below the cards.                                                |
| `--line`                                                | Dividers inside a region.                                                                    |
| `--touch-target`                                        | 44 px.                                                                                       |

## Failure modes

These problems break the rules above. Fix them when you change the area, or as their own task.

| Problem                                               | Rule                              |
| ----------------------------------------------------- | --------------------------------- |
| Some views load visible content after the page shows. | Speed: final layout on the server |

## Enforcement

`bun run lint` runs stylelint with these rules on `app/`:

- A `font-size` is a `--text-*` token, `--reading-size`, a `calc()` or `max()` of a variable, `inherit`, or an `em` value.
- A gap, padding or margin uses no odd pixel value above 1 px.
- A `transition` or a finite `animation` uses a `--duration-*` token.

Photo initials take a third of the circle: `font-size: calc(var(--photo) / 3)`.

## Source

- [Laws of UX](https://lawsofux.com/), Jon Yablonski
- Tokens: `app/assets/postroom.css`
- Shared components: `app/components/` (`SettingsGroup`, `SettingsRow`, `PostroomModal`, `StatTile`, `PersonAvatar`, `ListPager`)
