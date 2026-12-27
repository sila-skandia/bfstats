using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable
#pragma warning disable CA1861 // EF-generated migration arrays.

namespace api.RecordingStats.Migrations
{
    /// <inheritdoc />
    public partial class InitialRecordingStats : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "DeletedUploaders",
                columns: table => new
                {
                    UserId = table.Column<int>(type: "INTEGER", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_DeletedUploaders", x => x.UserId);
                });

            migrationBuilder.CreateTable(
                name: "Imports",
                columns: table => new
                {
                    Id = table.Column<string>(type: "TEXT", nullable: false),
                    UserId = table.Column<int>(type: "INTEGER", nullable: false),
                    Hash = table.Column<string>(type: "TEXT", nullable: false),
                    Receipt = table.Column<string>(type: "TEXT", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Imports", x => x.Id);
                    table.UniqueConstraint("AK_Imports_UserId_Hash", x => new { x.UserId, x.Hash });
                });

            migrationBuilder.CreateTable(
                name: "Observations",
                columns: table => new
                {
                    ImportId = table.Column<string>(type: "TEXT", nullable: false),
                    Sequence = table.Column<int>(type: "INTEGER", nullable: false),
                    Json = table.Column<string>(type: "TEXT", nullable: false),
                    PlayerName = table.Column<string>(type: "TEXT", nullable: true, collation: "BINARY"),
                    VictimName = table.Column<string>(type: "TEXT", nullable: true, collation: "BINARY"),
                    Weapon = table.Column<string>(type: "TEXT", nullable: true, collation: "BINARY"),
                    Type = table.Column<string>(type: "TEXT", nullable: false, defaultValue: "unknown", collation: "BINARY"),
                    ServerGuid = table.Column<string>(type: "TEXT", nullable: true, collation: "BINARY"),
                    RoundId = table.Column<string>(type: "TEXT", nullable: true, collation: "BINARY"),
                    TimeSeconds = table.Column<double>(type: "REAL", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Observations", x => new { x.ImportId, x.Sequence });
                });

            migrationBuilder.CreateIndex(
                name: "IX_Imports_User",
                table: "Imports",
                column: "UserId");

            migrationBuilder.CreateIndex(
                name: "IX_Observations_Player_Type_Weapon",
                table: "Observations",
                columns: new[] { "PlayerName", "Type", "Weapon" });

            migrationBuilder.CreateIndex(
                name: "IX_Observations_Round_Time",
                table: "Observations",
                columns: new[] { "RoundId", "TimeSeconds" });

            migrationBuilder.CreateIndex(
                name: "IX_Observations_Server_Player_Type_Weapon",
                table: "Observations",
                columns: new[] { "ServerGuid", "PlayerName", "Type", "Weapon" });

            migrationBuilder.CreateIndex(
                name: "IX_Observations_Victim_Type",
                table: "Observations",
                columns: new[] { "VictimName", "Type" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "DeletedUploaders");

            migrationBuilder.DropTable(
                name: "Imports");

            migrationBuilder.DropTable(
                name: "Observations");
        }
    }
}