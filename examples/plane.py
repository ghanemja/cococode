"""1 m span RC trainer: lofted fuselage, NACA 2412 tapered wing, tail, prop."""
from build123d import *
import math

span = 1000        # [600:1400] wing span
root_chord = 180   # [120:260]
tip_chord = 120    # [80:200]
wing_x = 230       # [120:260] wing leading edge from the nose
fus_len = 760      # [500:1000] fuselage length
battery_x = 239    # [60:420] battery centre from the nose

def naca2412(chord, n=40):
    m, p, t = 0.02, 0.4, 0.12
    up, lo = [], []
    for i in range(n + 1):
        x = (1 - math.cos(math.pi * i / n)) / 2
        yt = 5 * t * (0.2969 * math.sqrt(x) - 0.126 * x - 0.3516 * x**2 + 0.2843 * x**3 - 0.1036 * x**4)
        yc = m / p**2 * (2 * p * x - x * x) if x < p else m / (1 - p)**2 * (1 - 2 * p + 2 * p * x - x * x)
        up.append((x * chord, (yc + yt) * chord)); lo.append((x * chord, (yc - yt) * chord))
    pts = up[::-1] + lo[1:]
    pts[0] = pts[-1] = (chord, 0)
    return pts[:-1]

def wing_section(y, chord, x0, z0):
    pl = Plane(origin=(x0, y, z0), x_dir=(1, 0, 0), z_dir=(0, 1, 0))
    return pl * make_face(Polyline(*naca2412(chord), close=True))

sweep = (root_chord - tip_chord) / 4   # straight quarter-chord line
wing = loft([wing_section(-span / 2, tip_chord, wing_x + sweep, 92),
             wing_section(0, root_chord, wing_x, 84),
             wing_section(span / 2, tip_chord, wing_x + sweep, 92)], ruled=True)

stations = [(0, 30, 0), (60, 52, 2), (200, 62, 4), (420, 44, 8), (fus_len, 14, 22)]
fuselage = loft([Plane.YZ.offset(x) * Pos(0, z) * Ellipse(r, r * 1.15) for x, r, z in stations])

def tail_surface(x0, chord, half, plane_y=True):
    secs = []
    for s, c in ((-half, chord * 0.6), (0, chord), (half, chord * 0.6)):
        if plane_y:
            pl = Plane(origin=(x0 + (chord - c), s, 26), x_dir=(1, 0, 0), z_dir=(0, 1, 0))
        else:
            pl = Plane(origin=(x0 + (chord - c), 0, 26 + abs(s) if s >= 0 else 26), x_dir=(1, 0, 0), z_dir=(0, 0, 1))
        secs.append(pl * Rectangle(c, 6, align=(Align.MIN, Align.CENTER)))
    return secs

htail = loft(tail_surface(fus_len - 130, 110, 190))
vtail = loft([Plane(origin=(fus_len - 140, 0, 20), x_dir=(1, 0, 0), z_dir=(0, 0, 1)) * Rectangle(130, 6, align=(Align.MIN, Align.CENTER)),
              Plane(origin=(fus_len - 60, 0, 140), x_dir=(1, 0, 0), z_dir=(0, 0, 1)) * Rectangle(55, 4, align=(Align.MIN, Align.CENTER))])
tail = (htail + vtail) - offset(fuselage, amount=1.0)  # balsa tail surfaces, 1 mm glue gap to the tail cone
fuselage = fuselage - offset(fuselage, amount=-1.6)   # 1.6 mm printed skin, hollow

spinner = Pos(-18, 0, 0) * Rot(0, -90, 0) * Cone(24, 4, 34)
blade = Box(4, 230, 18)
prop = Pos(-12, 0, 0) * (fillet((blade + Rot(90, 0, 0) * blade).edges().filter_by(Axis.X), 1.5))
prop = prop - offset(spinner, amount=0.3)  # clear of the spinner, not sharing a surface

battery = Pos(battery_x, 0, 8) * Box(105, 34, 24)
motor = Pos(22, 0, 0) * Rot(0, 90, 0) * Cylinder(14, 26)
result = {"battery": battery, "motor": motor, "fuselage": fuselage, "tail": tail, "wing": wing, "prop": prop, "spinner": spinner}
