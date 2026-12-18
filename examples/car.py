"""1:18 sports car shell with separate glass and four wheels (printable display model)."""
from build123d import *

length = 250      # [180:320] body length
width = 105       # [80:130] body width
wheel_r = 20      # [14:28] wheel radius
wheel_w = 16      # [10:24] wheel width
arch_gap = 2.5    # [1:6] radial clearance in the wheel arches
wheelbase = 150   # [110:200]
front_axle = 52   # [40:70] from the nose

def section(x, w, h, z0, r):
    return Plane.YZ.offset(x) * Pos(0, z0 + h / 2) * RectangleRounded(w, h, min(r, w / 2 - 0.1, h / 2 - 0.1))

stations = [  # x, width, height, bottom z, corner radius
    (0, 0.84, 26, 16, 12), (28, 0.96, 38, 12, 16), (80, 1.0, 44, 10, 18),
    (170, 1.0, 46, 10, 18), (228, 0.96, 44, 12, 16), (length, 0.88, 36, 16, 12)]
body = loft([section(x, width * k, h, z, r) for x, k, h, z, r in stations])

# wheel arches: tunnels through the body, wheel radius plus the gap
axle_z = wheel_r + 2
for ax in (front_axle, front_axle + wheelbase):
    body -= Pos(ax, 0, axle_z) * Rot(90, 0, 0) * Cylinder(wheel_r + arch_gap, width + 10)

cab = [(92, 70, 3, 52), (122, 80, 26, 52), (172, 78, 25, 52), (206, 66, 3, 52)]
glass = loft([Plane.YZ.offset(x) * Pos(0, z + h / 2) * RectangleRounded(w, h, min(10, h / 2 - 0.1)) for x, w, h, z in cab])

glass = glass - body
wheels = {}
for name, ax, side in [("wheel_fl", front_axle, 1), ("wheel_fr", front_axle, -1),
                       ("wheel_rl", front_axle + wheelbase, 1), ("wheel_rr", front_axle + wheelbase, -1)]:
    tyre = Rot(90, 0, 0) * Cylinder(wheel_r, wheel_w)
    tyre = fillet(tyre.edges(), 3)
    rim = Rot(90, 0, 0) * Cylinder(wheel_r * 0.62, wheel_w + 2)
    tyre -= Pos(0, side * (wheel_w / 2 + 1), 0) * Rot(90, 0, 0) * Cylinder(wheel_r * 0.62, 4)
    for i in range(5):
        tyre -= Rot(0, 72 * i, 0) * Pos(wheel_r * 0.32, 0, 0) * Rot(90, 0, 0) * Cylinder(2.6, wheel_w + 4)
    y = side * (width / 2 - wheel_w / 2 - 3)
    wheels[name] = Pos(ax, y, axle_z) * tyre

result = {"body": body, "glass": glass, **wheels}
