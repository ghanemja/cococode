# Wrong on purpose: 0.1 mm between hub and ring fuses them when printed.
from build123d import *

outer_d = 50    # [36:80]
height = 10     # [8:16]
hub_d = 24      # [16:36] hub outside diameter at the ridge
bore = 8        # [4:12] finger hole
gap = 0.1
ridge = 3       # [2:4] how far the V ridge sticks out
rise = 3.6      # [3:5] half the ridge height: flanks steeper than 45° print without support

# The hub's V ridge sits in a matching groove in the ring, so the two are captive but free to turn.
r = hub_d / 2 - ridge
h = height
with BuildSketch(Plane.XZ) as hs:
    Polygon((0, 0), (r, 0), (r, h / 2 - rise), (r + ridge, h / 2), (r, h / 2 + rise), (r, h), (0, h), align=None)
hub_solid = revolve(hs.sketch, Axis.Z)
ring = Cylinder(outer_d / 2, height, align=(Align.CENTER, Align.CENTER, Align.MIN)) - offset(hub_solid, amount=gap)
hub = hub_solid - Cylinder(bore / 2, 3 * height)
result = {"hub": hub, "ring": ring}
