# GBP Serena Java initialization repair — 2026-11-02

The original Java initialization exceeded the adapter's 60-second wait while JDTLS imported 33 Maven modules and attempted downloads from internal repositories. Its default local repository also differed from IntelliJ's GBP repository. Switching to offline Maven import removed network waits, but project import still failed on plugin/dependency resolution and returned empty symbol results. Empty results were not accepted as a successful repair.

## Final configuration

GBP `.serena/project.local.yml` enables `typescript` and `java`. Java uses source analysis with 31 existing `BFF/.../src/main/java` source roots, JavaSE-17 from the installed Corretto 17, Maven/Gradle import disabled, and automatic builds disabled. The JDTLS server itself still runs on its bundled Java 21. `initializationOptions.settings.java.project.sourcePaths` is necessary to make the Java source roots explicit.

Serena applies language-server settings only to trusted projects. The global trust list was extended with the exact `/Users/linli/WebstormProjects/gbp` path, not a wildcard. Project business code, POMs and IntelliJ configuration were not edited. Existing config backups are under `~/.codepilot-mcp/backups/java-init-fix/`. The earlier experimental Maven settings and repair artifacts are not used by the final source-mode configuration. One missing public Lombok artifact was fetched into the existing Maven cache during diagnosis; no GBP build was run.

The CodePilot adapter now allows 180 seconds for Serena connection, project activation and symbol lookup; references already had a 180-second limit. Other adapters retain their existing defaults. This avoids reintroducing a 60-second boundary on a cold machine; it is not the primary initialization repair.

## Verified results

Through fresh local CodePilot MCP clients:

- HeaderConfigAIM class lookup: ~7 seconds with nonempty class/range evidence.
- HeaderConfigAIM/getHeaderInserter: ~5.5 seconds, valid method range.
- HeaderInserterAIMExtn references: ~8.6 seconds, two locations in HeaderConfigAIM.java (import and constructor call).
- EAMPageSubmit TypeScript lookup: ~7.2 seconds, valid class range.
- CodePilot's seven automated tests pass.

A fresh source-only workspace initially returned empty cross-file references until another file had been opened. This was not accepted as final. The final fix also creates root `.project` and `.classpath` Eclipse metadata: project name `gbp-serena-source`, 31 explicit Java source entries, JavaSE-17 container, no builders, and `.serena/java-analysis/bin` as the output location. JDTLS can now import a real Java source project without resolving Maven dependencies. Both files were absent before creation; neither existing metadata nor business source was overwritten.

Final cold-workspace check: JDTLS startup completed in 7.777 seconds; a reference query issued first (without priming callers) succeeded in 15.791 seconds with two locations. The live connected CodePilot MCP - Mac Tunnel then returned the same two references, and its Java method lookup succeeded. No Tunnel restart was necessary for the project settings because each adapter invocation starts a fresh Serena process. The adapter timeout-code changes still need the usual Gateway reload to be loaded by an already-running Gateway.

The final proof is SERENA_JAVA_LIVE_ACCEPTANCE.json in the task workspace. The earlier SERENA_JAVA_ACCEPTANCE.json retains diagnosis-phase results, including an empty result before the Eclipse metadata fix; use the final proof for acceptance.

Serena line/character positions are zero-based. The acceptance JSON lives in the task workspace as SERENA_JAVA_ACCEPTANCE.json.

## Limits and operation

This repairs source symbol/reference analysis. It does not prove that Maven compilation succeeds or that all external JAR symbols resolve. Source-only analysis can miss references requiring unavailable dependencies, reflection, generated sources or framework runtime wiring. New Java modules/source roots should be added to the local sourcePaths list. No dependency auto-download is required for normal source analysis.

New CodePilot adapter child processes read the local override at startup. Already-running standalone Serena sessions may retain the old language configuration until their own server is restarted; they are separate from the CodePilot child processes. No active shared standalone Serena server or Tunnel was stopped during this repair.

For rollback, remove the two newly created `.project`/`.classpath` files if they have not subsequently been adopted or edited for another purpose, restore the backed-up project.local.yml and remove only the exact GBP trust entry if no longer wanted. Do not overwrite unrelated later edits to the global Serena configuration.
