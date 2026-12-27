using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace api.RecordingStats.Migrations
{
    /// <inheritdoc />
    public partial class AddRecordingMod : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "Mod",
                table: "Observations",
                type: "TEXT",
                maxLength: 64,
                nullable: true,
                collation: "BINARY");

            migrationBuilder.AddColumn<string>(
                name: "Mod",
                table: "Imports",
                type: "TEXT",
                maxLength: 64,
                nullable: true,
                collation: "BINARY");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "Mod",
                table: "Observations");

            migrationBuilder.DropColumn(
                name: "Mod",
                table: "Imports");
        }
    }
}
