// const HtmlWebpackPlugin = require("html-webpack-plugin");
const webpack = require("webpack"); //to access built-in plugins
const path = require("path");

module.exports = {
  entry: "./build/main.js",
  output: {
    filename: "index.js",
    path: path.resolve(__dirname, "..", "public"),
    // The original omits "clean" and webpack's default is false; spelled out inside
    // output (webpack 5.75.0 rejects a top-level "clean") because this output directory
    // also holds the hand-written index.html, css/ and img/, which clean:true would
    // delete.
    clean: false,
  },
  // module: {
  //   rules: [
  //     {
  //       test: /\.(js|jsx)$/,
  //       use: "babel-loader",
  //     },
  //   ],
  // },
  plugins: [
    new webpack.ProvidePlugin({
      $: "jquery",
      jQuery: "jquery",
      "window.jQuery": "jquery",
    }),
  ],
};
