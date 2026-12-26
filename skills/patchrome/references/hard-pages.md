# Hard pages: iframes, shadow roots, CAPTCHAs, bot walls

## iframes

Snapshots include iframes, cross-site ones too; their refs carry a different frame prefix, like
`@f2e4`. Locators need the frame: `click --role checkbox --name Verify --frame 'iframe[title*=widget]'`.

## Closed shadow roots

A widget inside a closed shadow root shows up empty in the snapshot. CSS selectors pierce it:

```bash
patchrome click --selector '#cb' --frame 'iframe[src*="challenges"]'
patchrome fill --selector 'input#code' --frame 'iframe' 123456
```

## Canvas and anything without an element

Take a screenshot, read the pixel position, then:

```bash
patchrome click --at 120,340     # trusted click at viewport pixels, into whatever iframe is under it
patchrome type "hello"           # trusted keystrokes into the focused element
```

A plain `screenshot` has one image pixel per `--at` pixel: both count CSS pixels from the viewport's top left.

## The pointer: sheets, editors, maps, boards

Each tab has its own pointer. It never moves the user's cursor, and it works while the tab is in the
background. It moves like a hand, so one gesture takes 0.5 to 2 s and a drag up to 3 s.

Reach for it only when it is the shorter path. Try in this order:

1. A ref or locator: `click`, `fill`. Menus, toolbars and dialogs of a canvas app are plain elements.
2. The keyboard: `press`, `type`. In a spreadsheet, click the Name box, type `B2:D9`, press `Enter` to
   select a range. `paste --html table.html` fills cells from the selected one on. Arrows,
   `Shift+ArrowDown`, `Control+c` and the app's own shortcuts do the rest.
3. The pointer, when the thing has no element and no key:

```bash
patchrome click --at 412,236 --double                 # edit a cell, open an item
patchrome click --at 412,236 --button right           # context menu at that spot
patchrome click --at 520,380 --hold shift             # extend the selection to here
patchrome drag --at 412,236 --to 640,420              # select a range, move a shape, pan a map
patchrome drag --at 498,112 --to 560,112              # resize a column by its border
patchrome hover --at 300,90                           # tooltip or hover menu; screenshot to read it
patchrome scroll down 600 --at 500,400                # wheel over the grid, not the page
```

`hover`, `drag` and `scroll` take a ref or locator in place of `--at`, and `drag --to` takes a ref.
`scroll --hold control` zooms a map or a board.

- After a gesture, `screenshot` to see what it did: a canvas changes nothing in the snapshot.
- Read a point off a plain `screenshot`: one image pixel is one `--at` pixel. A `--full` or element
  screenshot has another origin, so its pixels are not `--at` points.
- A point is good for one screenshot. After a scroll, a zoom or a resize, take a new one.
- Both ends of a drag must show at once. A drag that fails part-way is called off with Escape.
- Off a Mac, `scroll` turns whole 100 px notches. The reply states the distance turned.
- `scroll --hold control` zooms the whole page where the page does not handle it. `press Control+0` resets it.
- A point outside the viewport fails with `bad_args`: scroll the spot into view first.
- `scroll` turns at most 10000 px. For the top or bottom, `press Home` or `press End`.
- After two misses on the same spot, go back to the keyboard or a locator.
- The user's own mouse can clear a hover when it crosses that window. Hover again, then act.
- Never drag a CAPTCHA slider or puzzle piece: that is solving it. Run `challenge --handoff`.
- `timeout: the tab did not take a pointer event` means the tab draws no frames. Its window is minimised
  or the tab is frozen: tell the user, or run `reload`.

## CAPTCHAs

Never solve one yourself: not by clicking its checkbox, reading its images or typing its characters.

```bash
patchrome challenge              # none | pending | solved, with vendor and box
patchrome challenge --handoff    # raises the tab for the user, waits up to 10 min
```

When `challenge` reports `pending`, tell the user, run `challenge --handoff`, and carry on once it
prints `solved` or `none`.

## Bot-wall interstitials

"Just a moment", "Prove your humanity" and similar pages often clear by themselves within seconds. One
early read reports a block that is not there:

```bash
patchrome open https://www.reddit.com/r/programming/
patchrome wait --title "Prove your humanity" --gone --timeout-ms 20000
patchrome snapshot
```

Only a wait that times out means blocked. Then run `challenge`, and hand off if it reports `pending`.
