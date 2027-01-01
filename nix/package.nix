{
  lib,
  stdenvNoCC,
  fetchurl,
  bun,
  makeWrapper,
}:

let
  root = ../.;
  agentPkg = builtins.fromJSON (builtins.readFile (root + "/apps/agent/package.json"));
  lockLines = map (lib.removeSuffix "\r") (lib.splitString "\n" (builtins.readFile (root + "/bun.lock")));

  fetchNpmFromLock = name:
    let
      prefix = "    \"${name}\": [\"${name}@";
      matches = builtins.filter (line: lib.hasPrefix prefix line) lockLines;
      line =
        if matches == [ ] then
          throw "nix/package.nix: could not find ${name} in bun.lock"
        else
          builtins.head matches;
      parsed = builtins.match "    \"${name}\": \\[\"${name}@([^\"]+)\",.*\"(sha512-[^\"]+)\"],?" line;
    in
    if parsed == null then
      throw "nix/package.nix: could not parse ${name} entry in bun.lock"
    else
      fetchurl {
        url = "https://registry.npmjs.org/${name}/-/${name}-${builtins.elemAt parsed 0}.tgz";
        hash = builtins.elemAt parsed 1;
      };

  paseoTokenTallyTgz = fetchNpmFromLock "paseo-token-tally";
  zodTgz = fetchNpmFromLock "zod";
in
stdenvNoCC.mkDerivation {
  pname = "token-tally-agent";
  version = agentPkg.version;

  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions [
      (root + "/package.json")
      (root + "/tsconfig.base.json")
      (root + "/apps/agent")
      (root + "/packages/protocol")
      (root + "/packages/hub-client")
    ];
  };

  nativeBuildInputs = [
    bun
    makeWrapper
  ];

  buildPhase = ''
    runHook preBuild

    mkdir -p node_modules/@token-tally node_modules/paseo-token-tally node_modules/zod
    tar -xzf "${paseoTokenTallyTgz}" --strip-components=1 -C node_modules/paseo-token-tally
    tar -xzf "${zodTgz}" --strip-components=1 -C node_modules/zod
    ln -s "$PWD/packages/protocol" node_modules/@token-tally/protocol
    ln -s "$PWD/packages/hub-client" node_modules/@token-tally/hub-client

    export HOME="$TMPDIR"
    bun build --target=bun --minify apps/agent/src/cli.ts --outfile token-tally-agent.js

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    install -Dm644 token-tally-agent.js "$out/libexec/token-tally-agent.js"
    makeWrapper "${bun}/bin/bun" "$out/bin/token-tally-agent" \
      --add-flags "$out/libexec/token-tally-agent.js"

    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    "$out/bin/token-tally-agent" --help | grep -q "token-tally-agent"
    runHook postInstallCheck
  '';

  meta = {
    description = "Self-hosted Token Tally collector daemon";
    homepage = "https://github.com/matchy233/token-tally-hub";
    license = lib.licenses.mit;
    mainProgram = "token-tally-agent";
    platforms = lib.platforms.unix;
  };
}
