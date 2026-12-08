
process IGV_TO_PNG {
    label 'C2M8T2'
    label 'puppeteer'
    maxForks 40
    tag "$fam"
    //beforeScript "mkdir -p home"
    //containerOptions "--overlay \"\$PWD/home\":/home/pptruser"
    containerOptions '--writable-tmpfs'
    /*
        - Generate PNGs for igv-report
        - Each task launches headless Chrome (~15 processes / 100+ threads). Slurm can pack many
          tasks onto one node, so export_igv_png.js waits for a free Chrome "slot" on the node
          (limit: params.igv_max_node_chromes). The limit is halved on each retry (20, 10, 5, ...)
          so that tasks which failed under load retry under progressively lighter conditions.
    */

      input:
    tuple val(fam), path(reports)

    output:
    tuple val(fam), path("*.png")

    script:
    def width = 600
    def height = 800
    def scale = 3

    // per-node Chrome limit for this attempt: halves on each retry, minimum 1
    def max_chromes = Math.max(1, (params.igv_max_node_chromes as int).intdiv(1 << (task.attempt - 1)))

    cmds = reports.collect{
      def id = (it.name =~ /igv_report\.(.*?)\.html/)[0][1]
      "export_igv_png.js $it SID_${id}.VID_ $width $height $scale"
    }.join('\n')

"""
export NODE_PATH=/home/pptruser/node_modules
export HOME=/home/pptruser/
export IGV_MAX_NODE_CHROMES=$max_chromes
$cmds
"""
}