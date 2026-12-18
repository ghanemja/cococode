"""Toy car, built from the task's description (graded against car.stl, made by car.target.py)."""
from build123d import *

length = 120      # [90:160]
width = 46        # [36:60]
clear = 6         # [3:10] ground clearance
body_h = 20       # [14:30]
wheel_d = 22      # [16:30]
wheel_w = 8       # [6:12]
front_axle = 25   # [18:40] from the front
rear_axle = 95    # [70:130]
proud = 2         # [0:4] how far the tyres stick out past the body sides

# body: a slab with rounded top edges and ends, arches cut for the wheels
with BuildPart() as b:
    with BuildSketch(Plane.XZ):
        with Locations((length / 2, clear + body_h / 2)):
            RectangleRounded(length, body_h, 5)
    extrude(amount=width / 2, both=True)
    fillet(b.edges().filter_by(Axis.X).group_by(Axis.Z)[-1], 7.5)
    for ax in (front_axle, rear_axle):
        with Locations(Location((ax, 0, wheel_d / 2), (90, 0, 0))):
            Cylinder(wheel_d / 2 + 1.5, width + 2, mode=Mode.SUBTRACT)

# cabin: loft from the base outline to the roof outline
base = Plane.XY.offset(clear + body_h - 1) * Pos(72.5, 0) * Rectangle(55, 40)
roof = Plane.XY.offset(clear + body_h + 13) * Pos(76, 0) * Rectangle(28, 38)
cabin = loft([base, roof], ruled=True)

wheels = [Pos(ax, s * (width / 2 + proud - wheel_w / 2), wheel_d / 2) * Rot(90, 0, 0) * Cylinder(wheel_d / 2, wheel_w)
          for ax in (front_axle, rear_axle) for s in (-1, 1)]
result = b.part + cabin + wheels[0] + wheels[1] + wheels[2] + wheels[3]
