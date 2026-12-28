from __future__ import annotations

import json
import math
import sys

from water.blueprint import render
from water.flow import UNITS, _usable, rewrite, value
from water import lexicon
from water.mechanics import simulate
from water.read import read
from water.tree import bodies, tree_id, validate

try:
    from water.compile import compile_scene
    from water.critic import critique
except ImportError:
    compile_scene = None
    critique = None

CONTROL_ORDER = ("angle", "speed", "height", "mass", "length", "stiffness")
ANGLE_OPTIONS = (15, 35, 55, 75)
SCALE_OPTIONS = (0.5, 0.75, 1.5, 2)
ZERO_SPEED_OPTIONS = (2, 5, 10, 20)
ZERO_VALUE_OPTIONS = (1, 2, 5, 10)


def _body_info(body):
    result = {"id": body.id}
    for key in ("name", "mass", "position", "velocity"):
        if key in body.attrs:
            result[key] = body.attrs[key]

    shape = body.child("shape")
    if shape is not None:
        result["shape"] = dict(shape.attrs)

    material = body.child("material")
    if material is not None and "name" in material.attrs:
        result["material"] = material.attrs["name"]

    velocity = body.attrs.get("velocity")
    if velocity is not None:
        result["speed"] = math.sqrt(sum(component * component for component in velocity))
    position = body.attrs.get("position")
    if position is not None:
        result["height"] = position[2]
    return result


def _usable_controls(tree, body_id):
    result = []
    for control in CONTROL_ORDER:
        if control not in UNITS or _usable(tree, body_id, control) is not None:
            continue
        result.append(
            {
                "control": control,
                "unit": UNITS[control],
                "value": value(tree, body_id, control),
            }
        )
    return result


def _environment_info(tree):
    static_bodies = []
    fluids = []
    for node in tree.children:
        if node.kind == "body" and node.attrs.get("static") is True:
            shape = node.child("shape")
            material = node.child("material")
            body = {
                "name": node.attrs.get("name"),
                "shape": shape.attrs.get("type") if shape is not None else None,
                "material": material.attrs.get("name") if material is not None else None,
            }
            if shape is not None and "normal" in shape.attrs:
                body["normal"] = shape.attrs["normal"]
            static_bodies.append(body)
        elif node.kind == "field" and node.attrs.get("type") == "fluid":
            fluid = {"medium": node.attrs.get("medium")}
            if "surface" in node.attrs:
                fluid["surface"] = node.attrs["surface"]
            fluids.append(fluid)
    return {"static_bodies": static_bodies, "fluids": fluids}


def _option_values(control, current):
    if control == "angle":
        return ANGLE_OPTIONS
    if current == 0:
        return ZERO_SPEED_OPTIONS if control == "speed" else ZERO_VALUE_OPTIONS
    return tuple(float(f"{current * factor:.3g}") for factor in SCALE_OPTIONS)


def _validate(tree):
    errors = validate(tree)
    if errors:
        raise ValueError("ill-formed tree: " + "; ".join(errors))


def run(request):
    if request.get("vocabulary") is True:
        return {
            "BODY_NOUNS": sorted(lexicon.BODY_NOUNS),
            "MATERIALS": sorted(lexicon.MATERIALS),
            "MEDIA": sorted(lexicon.MEDIA),
            "BODY_OF_WATER": sorted(lexicon.BODY_OF_WATER),
            "PLACES": sorted(lexicon.PLACES),
            "ANCHOR_NOUNS": sorted(lexicon.ANCHOR_NOUNS),
            "ROD_NOUNS": sorted(lexicon.ROD_NOUNS),
            "GROUND_NOUNS": sorted(lexicon.GROUND_NOUNS),
            "INCLINE_NOUNS": sorted(lexicon.INCLINE_NOUNS),
        }
    scene = request.get("scene")
    if not isinstance(scene, str) or not scene.strip():
        raise ValueError("scene is required")

    tree, unread = read(scene)
    dynamic = [body for body in bodies(tree) if body.attrs.get("static") is not True]
    if not dynamic:
        return {"error": "no dynamic body"}

    body_id = dynamic[0].id
    for item in request.get("rewrites", []):
        if not isinstance(item, dict):
            raise ValueError("invalid rewrite")
        if item.get("body") != body_id:
            raise ValueError("rewrite body does not match the main dynamic body")
        control = item.get("control")
        if control not in CONTROL_ORDER:
            raise ValueError("invalid rewrite control")
        rewritten_value = item.get("value")
        if isinstance(rewritten_value, bool) or not isinstance(rewritten_value, (int, float)):
            raise ValueError("invalid rewrite value")
        if not math.isfinite(rewritten_value):
            raise ValueError("invalid rewrite value")
        words = f"roll: {control} {rewritten_value:g} {UNITS[control]}"
        tree = rewrite(tree, body_id, control, float(rewritten_value), words)
        _validate(tree)

    if compile_scene is not None and request.get("compile") is True:
        tree, _compile_report = compile_scene(tree, settle_time=0.0, annotate_support=True)

    observations, _samples = simulate(tree)
    result = {
        "universe_id": tree_id(tree),
        "xml": render(tree, observations, unread),
        "body": _body_info(next(body for body in bodies(tree) if body.id == body_id)),
        "bodies": [_body_info(body) for body in dynamic],
        "observe": observations,
        "unread": list(unread),
        "environment": _environment_info(tree),
        "controls": _usable_controls(tree, body_id),
    }
    if critique is not None:
        result["critic"] = critique(tree, observations, expect_motion=False)

    hinge = request.get("hinge")
    if hinge is not None:
        if not isinstance(hinge, dict):
            raise ValueError("invalid hinge")
        control = hinge.get("control")
        available = next((item for item in result["controls"] if item["control"] == control), None)
        if available is None:
            raise ValueError("hinge control is not usable")
        custom_values = hinge.get("values")
        if isinstance(custom_values, list) and custom_values and all(
            not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v) and v > 0
            for v in custom_values
        ):
            opt_values = tuple(float(f"{float(v):.3g}") for v in custom_values)
        else:
            opt_values = _option_values(control, available["value"])
        options = []
        for option_value in opt_values:
            candidate = rewrite(
                tree,
                body_id,
                control,
                float(option_value),
                f"roll: {control} {option_value:g} {UNITS[control]}",
            )
            _validate(candidate)
            options.append({"value": option_value, "universe_id": tree_id(candidate)})
        result["options"] = options
    return result


def main():
    try:
        request = json.load(sys.stdin)
        response = run(request)
    except Exception:
        response = {"error": "water roll failed"}
    sys.stdout.write(json.dumps(response, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
