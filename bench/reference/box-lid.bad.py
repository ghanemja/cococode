# Wrong on purpose: the lid's lip is 0.3 mm per side wider than the opening, so it cannot go on.
from build123d import *

box = Box(70, 50, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
box -= Pos(0, 0, 2) * Box(66, 46, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid = Pos(0, 0, 30) * Box(70, 50, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
ring = Box(66.6, 46.6, 3, align=(Align.CENTER, Align.CENTER, Align.MAX)) - Box(63.4, 43.4, 3, align=(Align.CENTER, Align.CENTER, Align.MAX))
lid += Pos(0, 0, 30) * ring
result = {"box": box, "lid": lid}
