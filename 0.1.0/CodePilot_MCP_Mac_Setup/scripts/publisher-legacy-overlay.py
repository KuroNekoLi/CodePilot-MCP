#!/usr/bin/env python3
"""Render an owner-reviewed legacy migration overlay from volume metadata only.

This pure renderer does not read host configuration, access local credentials,
write files, run Docker, or perform a deployment. Input is only the normalized
Coordinator service volumes array from an owner-approved Compose inspection.
"""
import argparse, importlib.util, json, pathlib, re, sys
HERE=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("activation",HERE/"publisher-first-activation.py")
a=importlib.util.module_from_spec(spec);spec.loader.exec_module(a)

def render(volumes,source,template,network_key="migration"):
    a.require(pathlib.PurePosixPath(source).is_absolute(),"ACTIVATION_LEGACY_SOURCE_INVALID")
    a.require(isinstance(volumes,list) and all(isinstance(v,dict) for v in volumes),"ACTIVATION_VOLUME_METADATA_INVALID")
    a.require(sum(a.legacy_volume(v,source) for v in volumes)==1,"ACTIVATION_LEGACY_VOLUME_UNVERIFIED")
    retained=[v for v in volumes if not a.legacy_volume(v,source)]
    a.require(not any(v.get("source")==source or v.get("target")==a.LEGACY_DEST for v in retained),"ACTIVATION_LEGACY_VOLUME_RETAINED")
    anchor="  workflow-coordinator-production:\n    environment:\n"
    a.require(template.count(anchor)==1,"ACTIVATION_OVERLAY_TEMPLATE_INVALID")
    # Compose v2.24.4+ supports !override. The exact normalized mount options
    # of every unrelated volume are retained, not reconstructed from names.
    replacement="  workflow-coordinator-production:\n    volumes: !override "+json.dumps(retained,ensure_ascii=True)+"\n    environment:\n"
    replacement+="".join("      "+key+": !reset null\n" for key in sorted(a.LEGACY_ENV))
    result=template.replace(anchor,replacement,1)
    a.require(network_key in ("migration","default"),"ACTIVATION_NETWORK_KEY_INVALID")
    if network_key=="default":
        member="    networks:\n      - migration\n"
        resource="\nnetworks:\n  migration:\n    external: true\n"
        a.require(result.count(member)==1 and result.count(resource)==1,"ACTIVATION_OVERLAY_TEMPLATE_INVALID")
        result=result.replace(member,"    networks:\n      - default\n",1).replace(resource,"\n",1)
    return result

def main():
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--legacy-publisher-mount-source",required=True)
    cli.add_argument("--network-key",choices=("migration","default"),default="migration")
    args=cli.parse_args()
    volumes=json.load(sys.stdin)
    template=(HERE.parent/"docker-compose.publisher.yml").read_text(encoding="utf-8")
    sys.stdout.write(render(volumes,args.legacy_publisher_mount_source,template,args.network_key))
if __name__=="__main__":
    try:main()
    except Exception as error:
        code=str(error)
        print(code if re.fullmatch(r"[A-Z0-9_]{1,100}",code) else "ACTIVATION_OVERLAY_RENDER_FAILED",file=sys.stderr)
        sys.exit(1)
