# Clone the verified, quiescent M1 snapshot. Never modify a pre-existing database.
$ErrorActionPreference="Stop"
$PSNativeCommandUseErrorActionPreference=$true
$service="gard-python-postgres-1"
$owner="gard_python_owner"
$source="gard_python"
$ready=docker exec $service psql -X -At -v ON_ERROR_STOP=1 -U $owner -d $source -c "SELECT current_database()='gard_python' AND current_user='gard_python_owner' AND to_regnamespace('drizzle') IS NULL AND NOT EXISTS (SELECT FROM app.conversations) AND NOT EXISTS (SELECT FROM app.workflow_runs) AND NOT EXISTS (SELECT FROM workflow.checkpoints) AND EXISTS (SELECT FROM app.auctions)"
if($ready -ne "t"){throw "Use an initialized and verified M1 snapshot with empty runtime tables"}
$existing=docker exec $service psql -X -At -v ON_ERROR_STOP=1 -U $owner -d postgres -c "SELECT datname FROM pg_database"
foreach($label in "api","dispatch","ingestion","forms","integration","qa","rehearsal"){
    $name="gard_python_$label"
    if($name -notin $existing){
        docker exec $service createdb -U $owner -T $source $name
        Write-Output "Created $name"
    }
}
