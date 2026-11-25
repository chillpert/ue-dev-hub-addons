"""Builds a realistic Unreal-style history in UE59 for GitAddonTest.

Base branch: develop. Feature branches merge into develop with --no-ff; some stay open.
"""
import os, random, subprocess, sys, datetime, pathlib

ROOT = pathlib.Path(os.environ.get("GIT_TEST_REPO", r"C:\Users\chillpert\Repos\UE59"))
random.seed(59)

AUTHORS = {
    "alice": ("Alice Artist", "alice.artist@example.com"),
    "ben": ("Ben Designer", "ben.designer@example.com"),
    "chris": ("Chris Coder", "chris.coder@example.com"),
    "dana": ("Dana Lighting", "dana.lighting@example.com"),
    "me": None,  # the user's own git identity
}

clock = datetime.datetime(2026, 6, 1, 9, 0, 0)


def git(*args, check=True, env=None):
    r = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, encoding="utf-8", env=env)
    if check and r.returncode != 0:
        print("FAILED: git", *args, "\n", r.stdout, r.stderr)
        sys.exit(1)
    return r.stdout.strip()


def env_for(who):
    global clock
    clock += datetime.timedelta(hours=random.randint(2, 30), minutes=random.randint(0, 59))
    e = dict(os.environ)
    stamp = clock.strftime("%Y-%m-%dT%H:%M:%S+01:00")
    e["GIT_AUTHOR_DATE"] = stamp
    e["GIT_COMMITTER_DATE"] = stamp
    if AUTHORS[who]:
        n, m = AUTHORS[who]
        e["GIT_AUTHOR_NAME"] = n
        e["GIT_AUTHOR_EMAIL"] = m
        e["GIT_COMMITTER_NAME"] = n
        e["GIT_COMMITTER_EMAIL"] = m
    return e


def write(rel, text):
    p = ROOT / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8", newline="\n")


def asset(rel, size_kb=None):
    """A fake binary asset: Unreal's package magic, then random bytes."""
    p = ROOT / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    size = (size_kb or random.choice([24, 48, 96, 160, 320, 640])) * 1024
    p.write_bytes(bytes.fromhex("C1832A9E") + os.urandom(size - 4))


def commit(who, msg, add="-A"):
    git("add", add)
    git("commit", "-q", "-m", msg, env=env_for(who))


def merge(who, branch, msg=None):
    git("merge", "--no-ff", "-q", branch, "-m", msg or f"Merge branch '{branch}' into develop", env=env_for(who))


def header(name, body):
    return f"// Copyright UE59 Test Team. All Rights Reserved.\n\n#pragma once\n\n#include \"CoreMinimal.h\"\n{body}"


def cls(name, base, base_header, extra=""):
    h = header(name, f"""#include "{base_header}"
#include "{name}.generated.h"

UCLASS()
class UE59_API A{name} : public {base}
{{
	GENERATED_BODY()

public:
	A{name}();

protected:
	virtual void BeginPlay() override;
{extra}}};
""")
    cpp = f"""// Copyright UE59 Test Team. All Rights Reserved.

#include "{name}.h"

A{name}::A{name}()
{{
	PrimaryActorTick.bCanEverTick = false;
}}

void A{name}::BeginPlay()
{{
	Super::BeginPlay();
}}
"""
    return h, cpp


def main():
    os.chdir(ROOT)
    # ---------------- develop: project skeleton
    git("init", "-q", "-b", "develop")
    git("lfs", "install", "--local")
    git("config", "lfs.setlockablereadonly", "false")
    write(".gitignore", GITIGNORE)
    write(".gitattributes", GITATTRIBUTES)
    write("README.md", "# UE59\n\nTest project for the UE Dev Hub Git add-on.\n\nBase branch: `develop`. Feature branches are rebased onto it.\n")
    git("add", ".gitignore", ".gitattributes", "README.md", "UE59.uproject", "Config", "ue-dev-hub.toml")
    git("commit", "-q", "-m", "Initial project setup", env=env_for("chris"))

    # Source module
    write("Source/UE59.Target.cs", TARGET.format(kind="Game", name="UE59"))
    write("Source/UE59Editor.Target.cs", TARGET.format(kind="Editor", name="UE59Editor"))
    write("Source/UE59/UE59.Build.cs", BUILD_CS)
    write("Source/UE59/UE59.h", header("UE59", "\nDECLARE_LOG_CATEGORY_EXTERN(LogUE59, Log, All);\n"))
    write("Source/UE59/UE59.cpp", '// Copyright UE59 Test Team. All Rights Reserved.\n\n#include "UE59.h"\n#include "Modules/ModuleManager.h"\n\nIMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, UE59, "UE59");\n\nDEFINE_LOG_CATEGORY(LogUE59);\n')
    commit("chris", "Add the UE59 game module")

    for name, base, inc in [("UE59Character", "ACharacter", "GameFramework/Character.h"),
                            ("UE59GameMode", "AGameModeBase", "GameFramework/GameModeBase.h"),
                            ("InteractableActor", "AActor", "GameFramework/Actor.h")]:
        h, c = cls(name, base, inc)
        write(f"Source/UE59/{name}.h", h)
        write(f"Source/UE59/{name}.cpp", c)
        commit("chris", f"Add {name}")

    # First content
    for a in ["Content/Maps/MainMenu.umap", "Content/Maps/Level01_P.umap", "Content/Maps/Level01_Lighting.umap"]:
        asset(a, 400)
    commit("ben", "Block out MainMenu and Level01")
    for a in ["Content/Characters/Hero/SK_Hero.uasset", "Content/Characters/Hero/T_Hero_D.uasset",
              "Content/Characters/Hero/T_Hero_N.uasset", "Content/Characters/Hero/M_Hero.uasset",
              "Content/Characters/Hero/ABP_Hero.uasset"]:
        asset(a)
    commit("alice", "Import hero character")
    for a in ["Content/Props/SM_Crate.uasset", "Content/Props/SM_Barrel.uasset", "Content/Props/M_Wood.uasset",
              "Content/Props/T_Wood_D.uasset", "Content/Blueprints/BP_Door.uasset", "Content/Blueprints/BP_Chest.uasset"]:
        asset(a)
    commit("alice", "Add first props and door blueprint")
    write("Config/DefaultGame.ini", (ROOT / "Config/DefaultGame.ini").read_text(encoding="utf-8") + "\n[/Script/UnrealEd.ProjectPackagingSettings]\n+MapsToCook=(FilePath=\"/Game/Maps/MainMenu\")\n+MapsToCook=(FilePath=\"/Game/Maps/Level01_P\")\n")
    commit("ben", "Cook MainMenu and Level01")

    # ---------------- feat/inventory, merged
    git("switch", "-q", "-c", "feat/inventory")
    h = header("InventoryComponent", '#include "Components/ActorComponent.h"\n#include "InventoryComponent.generated.h"\n\nUCLASS(ClassGroup=(Custom), meta=(BlueprintSpawnableComponent))\nclass UE59_API UInventoryComponent : public UActorComponent\n{\n\tGENERATED_BODY()\n\npublic:\n\tUFUNCTION(BlueprintCallable)\n\tbool AddItem(FName ItemId, int32 Count = 1);\n\n\tUPROPERTY(EditAnywhere, BlueprintReadOnly)\n\tint32 MaxSlots = 20;\n\nprivate:\n\tTMap<FName, int32> Items;\n};\n')
    write("Source/UE59/InventoryComponent.h", h)
    write("Source/UE59/InventoryComponent.cpp", '// Copyright UE59 Test Team. All Rights Reserved.\n\n#include "InventoryComponent.h"\n\nbool UInventoryComponent::AddItem(FName ItemId, int32 Count)\n{\n\tif (Items.Num() >= MaxSlots && !Items.Contains(ItemId))\n\t{\n\t\treturn false;\n\t}\n\tItems.FindOrAdd(ItemId) += Count;\n\treturn true;\n}\n')
    commit("chris", "Add InventoryComponent")
    for a in ["Content/UI/WBP_Inventory.uasset", "Content/UI/T_SlotFrame.uasset", "Content/Data/DT_Items.uasset"]:
        asset(a)
    commit("ben", "Inventory widget and item table")
    asset("Content/UI/WBP_Inventory.uasset")
    commit("ben", "Inventory widget: show stack counts")
    git("switch", "-q", "develop")
    asset("Content/Maps/Level01_P.umap", 420)
    commit("ben", "Level01: first pass on the courtyard")
    merge("chris", "feat/inventory")
    git("branch", "-q", "-D", "feat/inventory")

    # ---------------- renames and moves
    (ROOT / "Content/Environment").mkdir(exist_ok=True)
    git("mv", "Content/Props", "Content/Environment/Props")
    commit("alice", "Move props under Environment")
    git("mv", "Content/Blueprints/BP_Door.uasset", "Content/Blueprints/BP_DoorActor.uasset")
    commit("ben", "Rename BP_Door to BP_DoorActor")
    # rename + edit in one commit (code)
    git("mv", "Source/UE59/InteractableActor.h", "Source/UE59/InteractableBase.h")
    git("mv", "Source/UE59/InteractableActor.cpp", "Source/UE59/InteractableBase.cpp")
    for f in ["InteractableBase.h", "InteractableBase.cpp"]:
        p = ROOT / "Source/UE59" / f
        t = p.read_text(encoding="utf-8").replace("InteractableActor", "InteractableBase")
        if f.endswith(".h"):
            t = t.replace("virtual void BeginPlay() override;", "virtual void BeginPlay() override;\n\n\tUFUNCTION(BlueprintNativeEvent)\n\tvoid Interact(AActor* Instigator);")
        p.write_text(t, encoding="utf-8", newline="\n")
    commit("chris", "Rename InteractableActor to InteractableBase and add Interact")
    # rename + edit (asset)
    git("mv", "Content/Characters/Hero/T_Hero_D.uasset", "Content/Characters/Hero/T_Hero_BaseColor.uasset")
    asset("Content/Characters/Hero/T_Hero_BaseColor.uasset")
    commit("alice", "Hero: rename and repaint the base color texture")

    # deletion
    git("rm", "-q", "Content/Maps/Level01_Lighting.umap")
    commit("dana", "Remove Level01_Lighting, lighting lives in the persistent level now")

    # ---------------- fix/door-collision, merged
    git("switch", "-q", "-c", "fix/door-collision")
    asset("Content/Blueprints/BP_DoorActor.uasset")
    commit("ben", "BP_DoorActor: collision only on the frame")
    write("Source/UE59/InteractableBase.cpp", (ROOT / "Source/UE59/InteractableBase.cpp").read_text(encoding="utf-8") + "\nvoid AInteractableBase::Interact_Implementation(AActor* Instigator)\n{\n\tUE_LOG(LogTemp, Log, TEXT(\"%s interacted with %s\"), *GetNameSafe(Instigator), *GetName());\n}\n")
    commit("chris", "Default Interact implementation logs")
    git("switch", "-q", "develop")
    merge("ben", "fix/door-collision")
    git("branch", "-q", "-D", "fix/door-collision")

    # unicode and spaces
    asset("Content/Maps/Test Level 01.umap", 200)
    asset("Content/Characters/Größe/SK_Ünïcödé.uasset", 64)
    asset("Content/Environment/Props/SM_Kiste (alt).uasset", 48)
    write("Docs/Plan[1].txt", "Sprint plan, draft 1\n")
    write("Docs/Plan1.txt", "Sprint plan, numbered copy\n")
    write("Docs/Notizen über Größen.md", "# Notizen\n\nÄ Ö Ü ß — 日本語 — emoji 🎮\n")
    commit("dana", "Add test level, unicode assets and planning docs")

    # ---------------- feat/main-menu, merged with a conflicting-ish history (both touch Build.cs)
    git("switch", "-q", "-c", "feat/main-menu")
    for a in ["Content/UI/WBP_MainMenu.uasset", "Content/UI/T_MenuBackground.uasset", "Content/Audio/SC_MenuMusic.uasset"]:
        asset(a)
    commit("ben", "Main menu widget")
    p = ROOT / "Source/UE59/UE59.Build.cs"
    p.write_text(p.read_text(encoding="utf-8").replace('"InputCore"', '"InputCore", "UMG", "Slate", "SlateCore"'), encoding="utf-8", newline="\n")
    commit("chris", "Build: depend on UMG and Slate")
    asset("Content/Maps/MainMenu.umap", 410)
    commit("ben", "MainMenu map uses WBP_MainMenu")
    git("switch", "-q", "develop")
    h, c = cls("HealthComponent", "AActor", "GameFramework/Actor.h")
    write("Source/UE59/HealthComponent.h", h.replace("class UE59_API AHealthComponent : public AActor", "class UE59_API AHealthComponent : public AActor // TODO make it a component"))
    write("Source/UE59/HealthComponent.cpp", c)
    commit("chris", "Add HealthComponent stub")
    merge("chris", "feat/main-menu")
    git("branch", "-q", "-D", "feat/main-menu")

    # a run of everyday commits on develop
    everyday = [
        ("alice", "Hero: tweak normal map", ["Content/Characters/Hero/T_Hero_N.uasset"]),
        ("dana", "Level01: lighting pass", ["Content/Maps/Level01_P.umap"]),
        ("ben", "BP_Chest opens with a timeline", ["Content/Blueprints/BP_Chest.uasset"]),
        ("alice", "Barrel LODs", ["Content/Environment/Props/SM_Barrel.uasset"]),
        ("dana", "Test Level 01: sky and fog", ["Content/Maps/Test Level 01.umap"]),
        ("ben", "Items: add potions", ["Content/Data/DT_Items.uasset"]),
    ]
    for who, msg, files in everyday:
        for f in files:
            asset(f)
        commit(who, msg)
    p = ROOT / "Source/UE59/UE59Character.h"
    p.write_text(p.read_text(encoding="utf-8").replace("protected:", "public:\n\tUPROPERTY(EditAnywhere, Category = \"Movement\")\n\tfloat SprintSpeed = 900.f;\n\nprotected:"), encoding="utf-8", newline="\n")
    commit("chris", "Character: sprint speed")
    git("rm", "-q", "Content/Environment/Props/SM_Kiste (alt).uasset")
    commit("alice", "Remove the old crate variant")
    write("README.md", (ROOT / "README.md").read_text(encoding="utf-8") + "\n## Layout\n\n- `Content/Environment` props and set dressing\n- `Content/Characters` characters\n- `Source/UE59` game code\n")
    commit("me", "README: describe the folder layout")

    # ---------------- open branches (pushed, not merged)
    git("switch", "-q", "-c", "feat/weather-system")
    h, c = cls("WeatherManager", "AActor", "GameFramework/Actor.h", "\n\tUPROPERTY(EditAnywhere)\n\tfloat RainIntensity = 0.f;\n")
    write("Source/UE59/WeatherManager.h", h)
    write("Source/UE59/WeatherManager.cpp", c)
    commit("me", "Add WeatherManager")
    for a in ["Content/Environment/Weather/NS_Rain.uasset", "Content/Environment/Weather/M_Puddles.uasset"]:
        asset(a)
    commit("me", "Rain particles and puddle material")
    asset("Content/Maps/Level01_P.umap", 430)
    commit("me", "Level01: place the weather manager")
    asset("Content/Environment/Weather/NS_Rain.uasset")
    commit("me", "Rain: denser near the camera")

    git("switch", "-q", "develop")
    git("switch", "-q", "-c", "fix/crash-on-load")
    p = ROOT / "Source/UE59/UE59GameMode.cpp"
    p.write_text(p.read_text(encoding="utf-8").replace("Super::BeginPlay();", "Super::BeginPlay();\n\tif (!GetWorld())\n\t{\n\t\treturn;\n\t}"), encoding="utf-8", newline="\n")
    commit("me", "GameMode: guard against a missing world")

    git("switch", "-q", "develop")
    git("switch", "-q", "-c", "wip/lighting-test")
    asset("Content/Maps/Level01_P.umap", 440)
    commit("dana", "WIP lighting experiment")

    # a long branch, more than 100 commits
    git("switch", "-q", "develop")
    git("switch", "-q", "-c", "feat/long-branch")
    for i in range(1, 131):
        write("Docs/Changelog.md", "".join(f"- entry {j}\n" for j in range(1, i + 1)))
        if i % 25 == 0:
            asset("Content/Data/DT_Balance.uasset", 24)
        commit("me", f"Balance pass {i}")

    git("switch", "-q", "develop")
    print(git("log", "--oneline", "--all", "--graph", "-n", "40"))
    print("commits on develop:", git("rev-list", "--count", "develop"))


GITIGNORE = """# Unreal Engine
Binaries/
DerivedDataCache/
Intermediate/
Saved/
Build/
Builds/
Plugins/**/Binaries/
Plugins/**/Intermediate/
.vs/
.vscode/
.idea/
*.sln
*.suo
*.opensdf
*.sdf
*.VC.db
*.VC.opendb
*.code-workspace
compile_commands.json
# Unreal per-user folders
Content/Developers/
Content/Collections/
# UE Dev Hub personal overrides
ue-dev-hub.local.toml
# OS
Thumbs.db
.DS_Store
"""

GITATTRIBUTES = """* text=auto eol=lf
*.bat text eol=crlf

# Unreal assets: LFS and lockable, so only one person edits a binary at a time.
*.uasset filter=lfs diff=lfs merge=lfs -text lockable
*.umap filter=lfs diff=lfs merge=lfs -text lockable
# Other binaries: LFS
*.png filter=lfs diff=lfs merge=lfs -text
*.jpg filter=lfs diff=lfs merge=lfs -text
*.tga filter=lfs diff=lfs merge=lfs -text
*.psd filter=lfs diff=lfs merge=lfs -text lockable
*.fbx filter=lfs diff=lfs merge=lfs -text lockable
*.wav filter=lfs diff=lfs merge=lfs -text
*.bnk filter=lfs diff=lfs merge=lfs -text
*.blend filter=lfs diff=lfs merge=lfs -text lockable
"""

TARGET = """// Copyright UE59 Test Team. All Rights Reserved.

using UnrealBuildTool;
using System.Collections.Generic;

public class {name}Target : TargetRules
{{
	public {name}Target(TargetInfo Target) : base(Target)
	{{
		Type = TargetType.{kind};
		DefaultBuildSettings = BuildSettingsVersion.Latest;
		IncludeOrderVersion = EngineIncludeOrderVersion.Latest;
		ExtraModuleNames.Add("UE59");
	}}
}}
"""

BUILD_CS = """// Copyright UE59 Test Team. All Rights Reserved.

using UnrealBuildTool;

public class UE59 : ModuleRules
{
	public UE59(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;

		PublicDependencyModuleNames.AddRange(new string[] { "Core", "CoreUObject", "Engine", "InputCore", "EnhancedInput" });
	}
}
"""

if __name__ == "__main__":
    main()
