## Fixed · #539 · An agent's clicks now land and its screenshots are real pictures in a browser tab that isn't on screen.

A tab no pane had shown was 0×0: its page had no viewport, so a click landed on nothing and the screenshot was an
empty file. Every tab now keeps a real size (the pane's last one, else 1280×800), a tab the agent drives keeps drawing
outside the window while it isn't shown, and an empty picture fails with a clear error instead of a 0-byte file.
