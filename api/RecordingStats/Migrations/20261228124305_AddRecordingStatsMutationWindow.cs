using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace api.RecordingStats.Migrations
{
    /// <inheritdoc />
    public partial class AddRecordingStatsMutationWindow : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "RecordedRoundId",
                table: "Imports",
                type: "TEXT",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "RecordedRounds",
                columns: table => new
                {
                    Id = table.Column<string>(type: "TEXT", nullable: false),
                    MasterRoundId = table.Column<string>(type: "TEXT", nullable: true, collation: "BINARY"),
                    AnchorUtc = table.Column<string>(type: "TEXT", nullable: false),
                    AnchorProvenance = table.Column<string>(type: "TEXT", nullable: false),
                    MutationDeadline = table.Column<string>(type: "TEXT", nullable: false),
                    Closed = table.Column<bool>(type: "INTEGER", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_RecordedRounds", x => x.Id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_Imports_RecordedRoundId",
                table: "Imports",
                column: "RecordedRoundId");

            migrationBuilder.CreateIndex(
                name: "IX_RecordedRounds_MasterRoundId",
                table: "RecordedRounds",
                column: "MasterRoundId",
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "RecordedRounds");

            migrationBuilder.DropIndex(
                name: "IX_Imports_RecordedRoundId",
                table: "Imports");

            migrationBuilder.DropColumn(
                name: "RecordedRoundId",
                table: "Imports");
        }
    }
}
