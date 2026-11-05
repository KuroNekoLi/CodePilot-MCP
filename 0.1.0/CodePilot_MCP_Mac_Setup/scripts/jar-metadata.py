#!/usr/bin/env python3
"""Read one bounded class and Maven metadata; never execute or unpack target code."""
import base64, hashlib, json, re, struct, sys, zipfile
jar, entry = sys.argv[1:]
if not re.fullmatch(r'[A-Za-z_$][\w$]*(?:/[A-Za-z_$][\w$]*)*\.class', entry):
    raise ValueError('JAVA_ARCHIVE_ENTRY_DENIED')
with zipfile.ZipFile(jar) as archive:
    if sum(item.filename == entry for item in archive.infolist()) != 1:
        raise ValueError('JAVA_ARCHIVE_DUPLICATE_ENTRY')
    info = archive.getinfo(entry)
    if info.file_size > 2 * 1024 * 1024:
        raise ValueError('JAVA_CLASS_TOO_LARGE')
    content = archive.read(info)
    if content[:4] != b'\xca\xfe\xba\xbe':
        raise ValueError('JAVA_CLASS_INVALID')
    coordinates = []
    for item in archive.infolist():
        if re.fullmatch(r'META-INF/maven/[^/]+/[^/]+/pom.properties', item.filename) and item.file_size < 16384:
            props = dict(re.findall(r'^(groupId|artifactId|version)\s*=\s*(.+)$', archive.read(item).decode('utf-8').replace('\r',''), re.M))
            if all(k in props for k in ['groupId','artifactId','version']):
                coordinates.append(':'.join(props[k] for k in ['groupId','artifactId','version']))
    print(json.dumps({'class_sha256':hashlib.sha256(content).hexdigest(), 'major':struct.unpack('>H',content[6:8])[0], 'coordinates':coordinates, 'bytes_b64':base64.b64encode(content).decode()}))
