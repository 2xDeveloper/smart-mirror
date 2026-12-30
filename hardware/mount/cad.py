"""Small helpers on top of CadQuery: solids given by their corners or axis, and cut, join and export."""
import cadquery as cq
from cadquery import Vector as V

S = cq.Solid


def bx(x0, x1, y0, y1, z0, z1):
    """Box between two corners."""
    return S.makeBox(x1 - x0, y1 - y0, z1 - z0, pnt=V(x0, y0, z0))


def cyl(d, p, axis, length):
    """Cylinder of diameter d that starts at p and runs along axis."""
    return S.makeCylinder(d / 2, length, pnt=V(*p), dir=V(*axis).normalized())


def cone(d0, d1, h, p, axis):
    """Cone from diameter d0 at p to diameter d1 at height h along axis."""
    return S.makeCone(d0 / 2, d1 / 2, h, pnt=V(*p), dir=V(*axis))


def prism(points3d, vec):
    """Flat polygon (3D points in one plane) swept along vec."""
    face = cq.Face.makeFromWires(cq.Wire.makePolygon([V(*q) for q in points3d], close=True))
    return S.extrudeLinear(face, V(*vec))


def poly_prism(poly, z0, z1):
    """Shapely polygon (holes allowed) as a prism from z0 to z1."""
    ext = prism([(x, y, z0) for x, y in list(poly.exterior.coords)[:-1]], (0, 0, z1 - z0))
    holes = [prism([(x, y, z0 - 1) for x, y in list(h.coords)[:-1]], (0, 0, z1 - z0 + 2)) for h in poly.interiors]
    return ext.cut(*holes).clean() if holes else ext


def cut(a, tools):
    return a.cut(*tools).clean() if tools else a


def fuse(a, tools):
    return a.fuse(*tools).clean() if tools else a


def export(s, path):
    cq.exporters.export(cq.Workplane(obj=s), path, exportType="STL", tolerance=0.02, angularTolerance=0.15)
