"""Run a CAD script with a Python CAD kernel and report what it built.

This is coco's driver for the Python kernels (build123d, CadQuery, smlibquery, smlibpy, FreeCAD). It speaks
the same protocol as any external kernel coco can be configured with:

    python coco_cad_driver.py --kernel NAME --script PATH --out DIR [--formats stl,step] [--params JSON]
    python coco_cad_driver.py --kernel NAME --detect
    python coco_cad_driver.py --kernel NAME --serve

--serve keeps the kernel loaded: each stdin line is a JSON request, {"script", "out", "formats",
"params"} or {"detect": true}, answered with the same marker and report as a one-off run. Loading
OpenCascade takes a second or more, so this makes repeated builds much faster.

The report is one JSON object on the last stdout line, after the marker line @@COCO_CAD_REPORT@@,
so anything the script prints itself is kept apart from it:

    {"ok": true, "kernel": "build123d", "version": "0.9", "bodies": [
        {"name": "bracket", "volume": 1234.5, "area": 987.6, "bbox": [[x0,y0,z0],[x1,y1,z1]],
         "valid": true, "solids": 1, "faces": 14, "edges": 36, "files": {"stl": "...", "step": "..."}}],
     "warnings": [], "error": null}

Which objects count as the result, in order of preference:
  1. objects passed to show_object(obj, name=...)   (the CQ-editor convention)
  2. a variable named `result` (a shape, or a list or dict of shapes)
  3. the last top-level variable that holds a shape
"""
import argparse
import ast
import json
import math
import os
import struct
import sys
import traceback

MARKER = "@@COCO_CAD_REPORT@@"


def emit(report):
    sys.stdout.flush()
    sys.stdout.write("\n" + MARKER + "\n" + json.dumps(report) + "\n")
    sys.stdout.flush()


def write_binary_stl(path, points, triangles, name="coco"):
    """Write triangles (index triples into points) as a binary STL."""
    with open(path, "wb") as f:
        header = ("coco " + name).encode("ascii", "replace")[:80]
        f.write(header + b" " * (80 - len(header)))
        f.write(struct.pack("<I", len(triangles)))
        for a, b, c in triangles:
            p0, p1, p2 = points[a], points[b], points[c]
            ux, uy, uz = p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]
            vx, vy, vz = p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]
            nx, ny, nz = uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx
            n = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
            f.write(struct.pack("<12fH", nx / n, ny / n, nz / n, *p0, *p1, *p2, 0))


# --------------------------------------------------------------------------- kernels
# Each kernel adapter answers: version(), is_shape(obj), normalize(obj) -> shape or None,
# props(shape) -> dict, export(shape, fmt, path) -> bool (False: format not supported).


class Build123d:
    name = "build123d"
    formats = ("stl", "step", "brep", "gltf")

    def __init__(self):
        import build123d as bd

        self.bd = bd

    def version(self):
        return getattr(self.bd, "__version__", "")

    def normalize(self, obj):
        bd = self.bd
        # Builder contexts (BuildPart and friends) hold their result in .part / .sketch / .line.
        for attr in ("part", "sketch", "line"):
            if type(obj).__name__.startswith("Build") and hasattr(obj, attr):
                try:
                    obj = getattr(obj, attr)
                except Exception:
                    return None
                break
        return obj if isinstance(obj, bd.Shape) else None

    def props(self, s):
        bb = s.bounding_box()
        out = {
            "bbox": [[bb.min.X, bb.min.Y, bb.min.Z], [bb.max.X, bb.max.Y, bb.max.Z]],
            "faces": len(s.faces()),
            "edges": len(s.edges()),
            "solids": len(s.solids()),
        }
        def valid():
            v = s.is_valid  # a method in older build123d, a property in newer
            return bool(v() if callable(v) else v)

        for key, fn in (("volume", lambda: s.volume), ("area", lambda: s.area), ("valid", valid)):
            try:
                out[key] = fn()
            except Exception:
                pass
        return out

    def export(self, s, fmt, path):
        bd = self.bd
        if fmt == "stl":
            bd.export_stl(s, path, tolerance=0.01, angular_tolerance=0.2)
        elif fmt == "step":
            bd.export_step(s, path)
        elif fmt == "brep":
            bd.export_brep(s, path)
        elif fmt == "gltf":
            bd.export_gltf(s, path)
        else:
            return False
        return True


class CadQuery:
    name = "cadquery"
    formats = ("stl", "step", "brep", "amf", "3mf", "svg")

    def __init__(self):
        import cadquery as cq

        self.cq = cq

    def version(self):
        return getattr(self.cq, "__version__", "")

    def normalize(self, obj):
        cq = self.cq
        if isinstance(obj, cq.Assembly):
            return obj.toCompound()
        if isinstance(obj, cq.Workplane):
            vals = [v for v in obj.vals() if isinstance(v, cq.Shape)]
            if not vals:
                return None
            return vals[0] if len(vals) == 1 else cq.Compound.makeCompound(vals)
        if isinstance(obj, cq.Sketch):
            return None
        return obj if isinstance(obj, cq.Shape) else None

    def props(self, s):
        bb = s.BoundingBox()
        out = {
            "bbox": [[bb.xmin, bb.ymin, bb.zmin], [bb.xmax, bb.ymax, bb.zmax]],
            "faces": len(s.Faces()),
            "edges": len(s.Edges()),
            "solids": len(s.Solids()),
        }
        for key, fn in (("volume", s.Volume), ("area", s.Area), ("valid", lambda: bool(s.isValid()))):
            try:
                out[key] = fn()
            except Exception:
                pass
        return out

    def export(self, s, fmt, path):
        if fmt not in self.formats:
            return False
        if fmt == "stl":
            self.cq.exporters.export(s, path, tolerance=0.01, angularTolerance=0.2)
        else:
            self.cq.exporters.export(s, path)
        return True


class SmlibQuery:
    """smlibquery: a CadQuery-style API on NVIDIA SMLib (usd-brep). Exact NURBS B-rep; no STEP writer."""

    name = "smlibquery"
    formats = ("stl", "usda", "smb")

    def __init__(self):
        import smlibquery as sq
        import usd_brep as u

        self.sq = sq
        self.u = u

    def version(self):
        return getattr(self.sq, "__version__", "")

    def normalize(self, obj):
        sq, u = self.sq, self.u
        if isinstance(obj, sq.Workplane):
            try:
                obj = obj.val()
            except Exception:
                return None
        if isinstance(obj, sq.Assembly):
            for attr in ("toCompound", "val", "solid"):
                if hasattr(obj, attr):
                    try:
                        obj = getattr(obj, attr)()
                        break
                    except Exception:
                        continue
        return obj if isinstance(obj, u.Brep) else None

    def props(self, b):
        try:
            lo, hi = b.bounding_box(tight=True)
        except TypeError:
            lo, hi = b.bounding_box()
        out = {"bbox": [list(lo), list(hi)], "faces": b.face_count(), "edges": b.edge_count(), "solids": 1}
        for key, fn in (("volume", b.volume), ("area", b.area), ("valid", lambda: bool(b.is_manifold_solid()))):
            try:
                out[key] = fn()
            except Exception:
                pass
        return out

    def export(self, b, fmt, path):
        if fmt == "stl":
            mesh = b.tessellate(chord_height_tolerance=0.01, curve_angle_tolerance_deg=10, surface_angle_tolerance_deg=10)
            points, triangles = mesh_arrays(mesh)
            write_binary_stl(path, points, triangles, "smlibquery")
        elif fmt == "usda":
            self.sq.export_usd(b, path)
        elif fmt == "smb":
            b.write_to_file(path, ascii=False)
        else:
            return False
        return True


class SmlibPy:
    """smlibpy (AWV Informatik): build123d-style algebra on NVIDIA SMLib. Exact NURBS B-rep, with STEP."""

    name = "smlibpy"
    formats = ("stl", "step", "glb", "obj")

    def __init__(self):
        import smlibpy

        self.sp = smlibpy

    def version(self):
        return getattr(self.sp, "__version__", "")

    def prepare(self, show_object):
        # The script's own show() (from smlibpy import *) would open smlibpy's viewer; collect instead.
        self.sp.show = show_object

    def normalize(self, obj):
        if not isinstance(obj, self.sp.Shape):
            return None
        solids = getattr(obj, "solids", None)
        try:
            return obj if solids is not None and len(solids() if callable(solids) else solids) > 0 else None
        except Exception:
            return None

    def props(self, s):
        bb = s.bbox()
        out = {"bbox": [list(bb.min), list(bb.max)], "faces": len(s.faces()), "edges": len(s.edges()), "solids": len(s.solids())}
        for key, fn in (("volume", lambda: s.volume), ("area", lambda: s.area), ("valid", lambda: bool(s.is_valid()))):
            try:
                out[key] = fn()
            except Exception:
                pass
        return out

    def export(self, s, fmt, path):
        if fmt not in self.formats:
            return False
        s.export(path)
        return True


def _freecad_lib_dirs():
    """Where FreeCAD's Python modules may live, for a Python that is not FreeCAD's own."""
    prefix = sys.prefix
    dirs = [os.environ.get("FREECAD_LIB", ""), os.path.join(prefix, "lib"), os.path.join(prefix, "lib", "freecad", "lib")]
    dirs += ["/usr/lib/freecad/lib", "/usr/lib/freecad-python3/lib", "/usr/local/lib/freecad/lib",
             "/Applications/FreeCAD.app/Contents/Resources/lib", "C:/Program Files/FreeCAD 1.0/bin"]
    return [d for d in dirs if d and os.path.isdir(d)]


class FreeCAD:
    """FreeCAD's Part workbench (OpenCascade). Scripts use `import FreeCAD as App, Part`."""

    name = "freecad"
    formats = ("stl", "step", "brep", "iges", "obj")

    def __init__(self):
        try:
            import FreeCAD as App  # noqa: N813
        except ImportError:
            for d in _freecad_lib_dirs():
                if d not in sys.path:
                    sys.path.append(d)
            import FreeCAD as App  # noqa: N813
        import Part

        self.App = App
        self.Part = Part

    def version(self):
        return ".".join(self.App.Version()[:3])

    def normalize(self, obj):
        Part = self.Part
        if hasattr(obj, "Shape") and not isinstance(obj, Part.Shape):  # a document object
            try:
                obj = obj.Shape
            except Exception:
                return None
        if isinstance(obj, Part.Shape) and not obj.isNull() and obj.Solids:
            return obj
        return None

    def props(self, s):
        bb = s.BoundBox
        out = {
            "bbox": [[bb.XMin, bb.YMin, bb.ZMin], [bb.XMax, bb.YMax, bb.ZMax]],
            "faces": len(s.Faces),
            "edges": len(s.Edges),
            "solids": len(s.Solids),
        }
        for key, fn in (("volume", lambda: s.Volume), ("area", lambda: s.Area), ("valid", lambda: bool(s.isValid()))):
            try:
                out[key] = fn()
            except Exception:
                pass
        return out

    def export(self, s, fmt, path):
        if fmt == "stl":
            points, triangles = s.tessellate(0.01)
            write_binary_stl(path, [(p.x, p.y, p.z) for p in points], triangles, "freecad")
        elif fmt == "step":
            s.exportStep(path)
        elif fmt == "brep":
            s.exportBrep(path)
        elif fmt == "iges":
            s.exportIges(path)
        elif fmt == "obj":
            import Mesh

            Mesh.Mesh(s.tessellate(0.01)).write(path)
        else:
            return False
        return True


def mesh_arrays(mesh):
    """Points and triangles from a usd_brep PolyBrep.

    to_mesh_arrays() gives `points` and `faces` as a flat polygon stream [n, i0, ..., i(n-1), n, ...],
    plus `face_normals`, used here to make every triangle wind counter-clockwise seen from outside.
    """
    arrays = mesh.to_mesh_arrays()
    points = [tuple(float(c) for c in p) for p in arrays["points"]]
    stream = [int(i) for i in arrays["faces"]]
    normals = arrays.get("face_normals") or []
    triangles = []
    k = 0
    face = 0
    while k < len(stream):
        n = stream[k]
        poly = stream[k + 1 : k + 1 + n]
        k += 1 + n
        fn = normals[face] if face < len(normals) else None
        face += 1
        for j in range(1, n - 1):  # fan-triangulate
            tri = (poly[0], poly[j], poly[j + 1])
            if fn is not None:
                p0, p1, p2 = points[tri[0]], points[tri[1]], points[tri[2]]
                ux, uy, uz = p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]
                vx, vy, vz = p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]
                cx, cy, cz = uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx
                if cx * fn[0] + cy * fn[1] + cz * fn[2] < 0:
                    tri = (tri[0], tri[2], tri[1])
            triangles.append(tri)
    return points, triangles


KERNELS = {"build123d": Build123d, "cadquery": CadQuery, "smlibquery": SmlibQuery, "smlibpy": SmlibPy, "freecad": FreeCAD}


# --------------------------------------------------------------------------- running


def _is_number(node):
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        node = node.operand
    return isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool)


def compile_with_params(source, filename, params):
    """Compile the script, with params replacing the numbers its top-level assignments give.

    `w = 60` and `w, d = 60, 40` become the param's value, so a script's own defaults are overridden by
    name (the way OpenSCAD's -D works). Line numbers are unchanged, so errors still point at the file.
    """
    tree = ast.parse(source, filename)
    numeric = {k: v for k, v in params.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}

    def const(value, at):
        return ast.copy_location(ast.Constant(value), at)

    for node in tree.body:
        if not isinstance(node, ast.Assign) or len(node.targets) != 1:
            continue
        target, value = node.targets[0], node.value
        if isinstance(target, ast.Name) and target.id in numeric and _is_number(value):
            node.value = const(numeric[target.id], value)
        elif isinstance(target, ast.Tuple) and isinstance(value, ast.Tuple) and len(target.elts) == len(value.elts):
            for i, (name, v) in enumerate(zip(target.elts, value.elts)):
                if isinstance(name, ast.Name) and name.id in numeric and _is_number(v):
                    value.elts[i] = const(numeric[name.id], v)
    return compile(tree, filename, "exec")


def load(name):
    """The kernel adapter, or an error report."""
    try:
        return KERNELS[name](), None
    except KeyError:
        return None, {"type": "UnknownKernel", "message": f"Unknown kernel {name!r}. Known: {', '.join(KERNELS)}"}
    except ImportError as e:
        return None, {"type": "KernelNotInstalled", "message": f"{name} is not installed for {sys.executable}: {e}"}


def run(args, kernel=None):
    report = {"ok": False, "kernel": args.kernel, "bodies": [], "warnings": [], "error": None}
    if kernel is None:
        kernel, err = load(args.kernel)
        if err:
            report["error"] = err
            return report
    report["version"] = kernel.version()

    shown = []

    def show_object(obj, name=None, options=None, **_):
        shown.append((name, obj))

    if hasattr(kernel, "prepare"):
        kernel.prepare(show_object)
    namespace = {"__name__": "__main__", "__file__": os.path.abspath(args.script), "show_object": show_object, "show": show_object}
    params = json.loads(args.params) if args.params else {}
    namespace.update(params)
    with open(args.script, encoding="utf-8") as f:
        source = f.read()
    script_dir = os.path.dirname(os.path.abspath(args.script))
    sys.path.insert(0, script_dir)
    cwd = os.getcwd()
    before = set(sys.modules)
    try:
        code = compile_with_params(source, args.script, params) if params else compile(source, args.script, "exec")
        os.chdir(script_dir)
        exec(code, namespace)
    except SyntaxError as e:
        report["error"] = {"type": "SyntaxError", "message": e.msg, "line": e.lineno, "text": (e.text or "").rstrip()}
        return report
    except BaseException as e:  # noqa: BLE001 - report everything the script raised
        tb = traceback.extract_tb(e.__traceback__)
        frames = [fr for fr in tb if os.path.abspath(fr.filename) == os.path.abspath(args.script)]
        line = frames[-1].lineno if frames else None
        report["error"] = {
            "type": type(e).__name__,
            "message": str(e),
            "line": line,
            "traceback": "".join(traceback.format_exception(type(e), e, e.__traceback__)[-6:]),
        }
        return report
    finally:
        os.chdir(cwd)
        # Forget the project's own modules, so an edited helper file is read again next time.
        for mod in set(sys.modules) - before:
            f = getattr(sys.modules[mod], "__file__", None) or ""
            if os.path.abspath(f).startswith(script_dir + os.sep):
                del sys.modules[mod]
        if sys.path and sys.path[0] == script_dir:
            sys.path.pop(0)

    candidates = list(shown)
    if not candidates and "result" in namespace:
        r = namespace["result"]
        if isinstance(r, dict):
            candidates = list(r.items())
        elif isinstance(r, (list, tuple)):
            candidates = [(None, v) for v in r]
        else:
            candidates = [("result", r)]
    if not candidates:
        for key, value in reversed(list(namespace.items())):
            if key.startswith("_") or key in ("show_object", "show"):
                continue
            if kernel.normalize(value) is not None:
                candidates = [(key, value)]
                report["warnings"].append(
                    f"No result named: used the last shape variable, {key!r}. Assign the final part to `result` "
                    "or call show_object(part, name=...) to be explicit."
                )
                break
    if not candidates:
        report["error"] = {
            "type": "NoResult",
            "message": "The script ran but produced no shape. Assign the part to `result`, or call show_object(part, name=\"...\").",
        }
        return report

    os.makedirs(args.out, exist_ok=True)
    formats = [f for f in (args.formats or "stl").split(",") if f]
    used = set()
    for i, (name, obj) in enumerate(candidates):
        shape = kernel.normalize(obj)
        if shape is None:
            report["warnings"].append(f"Skipped {name or 'object ' + str(i + 1)}: {type(obj).__name__} is not a solid shape.")
            continue
        base = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in (name or f"body{i + 1}")) or f"body{i + 1}"
        while base in used:
            base += "_"
        used.add(base)
        body = {"name": name or base}
        try:
            body.update(kernel.props(shape))
        except Exception as e:  # noqa: BLE001
            report["warnings"].append(f"Could not measure {body['name']}: {e}")
        files = {}
        for fmt in formats:
            path = os.path.join(args.out, f"{base}.{fmt}")
            try:
                if kernel.export(shape, fmt, path):
                    files[fmt] = path
                else:
                    report["warnings"].append(f"{kernel.name} cannot export {fmt}.")
            except Exception as e:  # noqa: BLE001
                report["warnings"].append(f"Export of {body['name']} to {fmt} failed: {e}")
        body["files"] = files
        report["bodies"].append(body)
    report["ok"] = bool(report["bodies"])
    if not report["ok"]:
        report["error"] = {"type": "NoResult", "message": "None of the result objects was a solid shape."}
    return report


def detect(name, k=None):
    if k is None:
        try:
            k = KERNELS[name]()
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "kernel": name, "error": {"type": type(e).__name__, "message": str(e)}}
    return {"ok": True, "kernel": name, "version": k.version(), "python": sys.version.split()[0], "formats": list(k.formats)}


def serve(name):
    """Answer one JSON request per stdin line, with the kernel loaded once."""
    kernel, err = load(name)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError as e:
            emit({"ok": False, "kernel": name, "bodies": [], "warnings": [], "error": {"type": "BadRequest", "message": str(e)}})
            continue
        if err:
            emit({"ok": False, "kernel": name, "bodies": [], "warnings": [], "error": err})
            continue
        if req.get("detect"):
            emit(detect(name, kernel))
            continue
        params = req.get("params")
        args = argparse.Namespace(
            kernel=name, script=req["script"], out=req["out"], formats=",".join(req.get("formats") or ["stl"]),
            params=json.dumps(params) if params else None,
        )
        emit(run(args, kernel))


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--kernel", required=True)
    p.add_argument("--script")
    p.add_argument("--out")
    p.add_argument("--formats", default="stl")
    p.add_argument("--params")
    p.add_argument("--detect", action="store_true")
    p.add_argument("--serve", action="store_true")
    args = p.parse_args()
    if args.serve:
        serve(args.kernel)
        return
    if args.detect:
        emit(detect(args.kernel))
        return
    if not args.script or not args.out:
        p.error("--script and --out are required")
    emit(run(args))


if __name__ == "__main__":
    main()
