from build123d import *

diameter = 50   # [30:90] outside
height = 25     # [15:50] with the lid on
wall = 1.6      # [1.2:3]
floor = 1.6     # [1.2:3]
lid_t = 1.6     # [1.2:3]
skirt = 8       # [5:15] how far the lid reaches down the outside
gap = 0.15      # [0.1:0.4] clearance per side

body_r = diameter / 2 - wall - gap   # the lid slips over the body
body_h = height - lid_t
body = Cylinder(body_r, body_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
body -= Pos(0, 0, floor) * Cylinder(body_r - wall, body_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
# a foot ring as wide as the lid, so the closed box is one smooth cylinder
foot_h = height - lid_t - skirt - 0.5
body += Cylinder(diameter / 2, foot_h, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(0, 0, floor) * Cylinder(body_r - wall, foot_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
lid = Pos(0, 0, height - lid_t - skirt) * (Cylinder(diameter / 2, skirt + lid_t, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Cylinder(diameter / 2 - wall, skirt, align=(Align.CENTER, Align.CENTER, Align.MIN)))
result = {"box": body, "lid": lid}
