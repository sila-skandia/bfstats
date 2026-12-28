using Microsoft.EntityFrameworkCore.Migrations;

namespace api.Migrations;

public partial class EnforceUniquePlayerAliasOwnership : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.AddColumn<bool>(
            name: "IsDisputed",
            table: "UserPlayerNames",
            type: "INTEGER",
            nullable: false,
            defaultValue: false);

        // Preserve all original IDs, names, accounts and dates. None of the
        // previously linked accounts has evidence of exclusive ownership.
        migrationBuilder.Sql("""
            UPDATE "UserPlayerNames"
            SET "IsDisputed" = 1
            WHERE "PlayerName" IN (
                SELECT "PlayerName"
                FROM "UserPlayerNames"
                GROUP BY "PlayerName"
                HAVING COUNT(DISTINCT "UserId") > 1
            );
            """);

        migrationBuilder.CreateIndex(
            name: "IX_UserPlayerNames_ActivePlayerName",
            table: "UserPlayerNames",
            column: "PlayerName",
            unique: true,
            filter: "NOT \"IsDisputed\"");

        // A disputed name stays reserved until its historical links are
        // explicitly resolved or removed. No account inherits it automatically.
        migrationBuilder.Sql("""
            CREATE TRIGGER "UserPlayerNames_RejectDisputedInsert"
            BEFORE INSERT ON "UserPlayerNames"
            WHEN NOT NEW."IsDisputed" AND EXISTS (
                SELECT 1 FROM "UserPlayerNames"
                WHERE "PlayerName" = NEW."PlayerName" AND "IsDisputed"
            )
            BEGIN
                SELECT RAISE(ABORT, 'Alias already claimed');
            END;

            CREATE TRIGGER "UserPlayerNames_RejectDisputedUpdate"
            BEFORE UPDATE OF "PlayerName", "IsDisputed" ON "UserPlayerNames"
            WHEN NOT NEW."IsDisputed" AND EXISTS (
                SELECT 1 FROM "UserPlayerNames"
                WHERE "PlayerName" = NEW."PlayerName" AND "IsDisputed" AND "Id" <> OLD."Id"
            )
            BEGIN
                SELECT RAISE(ABORT, 'Alias already claimed');
            END;
            """);
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.Sql("""
            DROP TRIGGER "UserPlayerNames_RejectDisputedUpdate";
            DROP TRIGGER "UserPlayerNames_RejectDisputedInsert";
            DROP INDEX "IX_UserPlayerNames_ActivePlayerName";
            ALTER TABLE "UserPlayerNames" DROP COLUMN "IsDisputed";
            """);
    }
}
