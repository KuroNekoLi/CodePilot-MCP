# Java dependency and JAR analysis

## What changed

CodePilot now connects Java source references to dependency implementations. It prefers the IDE's existing dependency resolution and decompiler: `search_symbol(include_external=true)` resolves the binary class, and JetBrains MCP `read_file` reads the JAR entry as decompiled Java. `get_file_text_by_path` is not equivalent: the currently installed IDE describes it as a project-relative text reader which rejects binary files.

`fullstack_trace` expands unresolved Java classes/calls through this reader and merges class, method and SQL evidence into the same graph. `java_dependency_inspect` returns a bounded decompiled line range for an explicitly named class.

```json
{"project_id":"<approved project>","class_name":"com.tcs.dd.model.DDDGGetBsnsEvntDtlOracle","start_line":32,"max_lines":100}
```

Then use `fullstack_trace` with query `getAllOptionsTest` to see the connected route/service/JAR/SQL graph. These tools do not execute target JARs or SQL.

## Dependency scope and versions

A local profile at `CODEPILOT_DATA_DIR/project-dependencies/<project_id>.json` binds an approved canonical project root to permitted JAR directories. GBP is configured for its existing `/Users/linli/work/.m2_BaNCSOne_Ext_Ang20` repository. Other projects do not inherit this binding. The tool accepts a class name, not a user-supplied filesystem path or executable command.

The live IDE selects the artifact. Exact package/class archive entries are required. Multiple matching artifact versions fail with `JAVA_DEPENDENCY_VERSION_AMBIGUOUS`; a 100-item search result is treated as truncated. Archive paths are canonicalized and must remain within a bound directory, including through symlinks. Unapproved projects, escaping paths, mismatched class entries, duplicate archive entries and oversized inputs are rejected.

## Evidence

Each dependency node reports provider, resolution basis, JAR path and entry, JAR SHA-256, class SHA-256, class major version, Maven coordinates and their basis, and the SHA-256 of the decompiler output. Coordinates come from embedded pom.properties when available, otherwise a matching Maven repository layout; the latter is explicitly labelled. JAR mutation during a read fails the operation.

Evidence origin is `decompiled`. Lines refer to the decompiled source, not original vendor source or bytecode LineNumberTable positions. A virtual `jar:<sha256>!/package/Class.java` path identifies the evidence; it is not a file claimed to exist in the project checkout.

## CFR fallback

CFR 0.152 is installed separately under `CodePilot-MCP/tools/cfr-0.152/cfr-0.152.jar`. It was downloaded from Maven Central and is checked against pinned SHA-256 `f686e8f3ded377d7bc87d216a90e9e9512df4156e75b06c655a16648ae8765b2` before use.

When IDE reading fails, CFR can decompile the already resolved class. When the IDE is unavailable, a previously saved project-specific class-to-JAR resolution is required and its JAR hash must still match. It is labelled `previous_ide_resolution`, not live classpath verification. Known cached reflective variants may be expanded; an unknown artifact is not silently substituted. No dependency or decompiler download occurs during a trace.

Python's standard zipfile reads one bounded class without extracting archive paths. Only trusted CFR is launched; the target archive is supplied as input/classpath data, never launched with `java -jar`. Temp files are removed after use. Input limits: 256 MiB JAR, 2 MiB class, 45-second decompiler/read deadline, 512 MiB CFR heap. A full trace attempts at most 16 dependency classes and reports errors/truncation.

## GBP acceptance, 2026-11-02

A fresh local MCP client discovered and called both tools. `fullstack_trace(getAllOptionsTest)` completed in approximately 25 seconds, inspected five dependency classes and produced a connected path:

```
CustomDropdownService.getAllOptions
  → DropdownService.getAllOptions
  → DDDGGetBsnsEvntDtl.get
  → DDDGGetBsnsEvntDtlOracle
  → DDDGGetBsnsEvntDtlOracle.get
  → embedded SQL: system_codes JOIN channel_config
```

The artifact is `com.tcs.dd:dropdowndata-provider:2.0.0-0-1`; JAR SHA-256 is `e05a05ee940f00503bf3dcb5020954f4cd35903d67db94c62e0652ed01e5bbb6`. The Oracle implementation calls `entityManager.createNativeQuery(sqlStatement.toString())`, then binds `p2lngCode` from `p1MO_INP_DD_GET_OPTS.getLanguageId()`. SQL fragments and nested parameter expressions are retained in the evidence.

The factory uses its canonical class name plus `Database.TYPE`; Oracle and Postgres implementations are therefore represented as runtime dispatch candidates. This analysis does not establish the current Database.TYPE value, connect to Oracle or prove a particular branch executed. The test route's Angular usage is still unresolved. Some other classes (including the request transformer) did not resolve through the current IDE and are reported separately; they do not prevent following the service branch into the SQL implementation.

Automated tests cover exact class resolution, version ambiguity, scope/symlink rejection, stale artifact hashes, CFR bytecode/decompilation, and a source→JAR→SQL fixture. The fixture contains a static initializer which writes a marker if executed; the marker remains absent. Existing source/approval/patch tests and SQL nested-binding regression checks also pass (10 tests).

New CodePilot tool discovery in the existing ChatGPT connection still requires loading the updated Gateway and refreshing tool metadata. This work did not restart the active Tunnel. Direct IDE `read_file` was tested against the live IDE, while the new CodePilot tools were tested with a new local MCP client.

Primary references: https://www.jetbrains.com/help/idea/decompiler.html ; https://www.benf.org/other/cfr/ ; https://central.sonatype.com/artifact/org.benf/cfr/0.152

## Without IntelliJ running

Tested with an unreachable IDE endpoint injected only into a fresh CodePilot test process; the user's real IDE was not closed. Serena `code_find` found a Java class in 5.9 seconds and `code_impact` returned two cross-file references in 7.4 seconds. `fullstack_trace(getAllOptionsTest)` completed in 23.9 seconds and read both Oracle/Postgres SQL implementations through CFR using unchanged, previously resolved JAR hashes. Evidence is saved as NO_IDEA_ACCEPTANCE.json in the task workspace.

Java symbols/references use Serena independently of the IDE. GBP's local source-analysis project explicitly lists its Java source roots; Maven/Gradle import and autobuild are disabled for this analysis server. Analysis does not wait for internal repository downloads. This is not verification of a full Maven build/classpath. The IDE-specific `jetbrains_*` tools still require the IDE; use the general `code_find`, `code_inspect`, `code_impact` and `fullstack_trace` tools without it.

Previously unresolved classes still fail explicitly without an IDE resolution or an approved dependency snapshot. New source roots must be added to the local source-analysis configuration; new or changed JAR versions require renewed resolution. No arbitrary Maven cache version is selected as a substitute.
